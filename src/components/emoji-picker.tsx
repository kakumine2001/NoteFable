"use client";

import dynamic from "next/dynamic";
import { useEffect, useRef, useState, type ComponentType, type CSSProperties, type DragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "@/components/emoji-picker.css";
import { useBackToClose } from "@/lib/use-back-to-close";
import { useMediaQuery } from "@/lib/use-media-query";
import { Upload } from "lucide-react";
import { useT } from "@/components/i18n-provider";
import type { Locale } from "@/lib/i18n/locale";
import { MAX_COVER_BYTES } from "@/lib/note-document";
import { isUploadedNoteIcon } from "@/lib/note-icon";
import { msg } from "@/lib/i18n/translate";
import { storageLimitFromUpload } from "@/lib/storage-limit-client";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";
import { DRAWER_MEDIA_QUERY } from "@/lib/breakpoints";

type FullEmojiPickerProps = {
  current: string | null;
  removeLabel: string;
  hideRemove?: boolean;
  onChange: (icon: string | null) => void;
  onClose: () => void;
};

type FullEmojiPickerModule = typeof import("./full-emoji-picker");

let loadedFullEmojiPicker: ComponentType<FullEmojiPickerProps> | null = null;
let loadedPreloadEmojiLocaleData: ((locale: Locale) => Promise<void>) | null = null;
let fullEmojiPickerPromise: Promise<FullEmojiPickerModule> | null = null;

// next/dynamic と空き時間の先読みで同じ import を使う（チャンク分割の食い違いを防ぐ）。
// 先読みが済んでいれば React.lazy を通さず直接描画して Loading emoji… のちらつきを避ける。
function loadFullEmojiPickerModule(): Promise<FullEmojiPickerModule> {
  if (!fullEmojiPickerPromise) {
    fullEmojiPickerPromise = import("./full-emoji-picker")
      .then((mod) => {
        loadedFullEmojiPicker = mod.default;
        loadedPreloadEmojiLocaleData = mod.preloadEmojiLocaleData ?? null;
        return mod;
      })
      .catch((error) => {
        fullEmojiPickerPromise = null;
        throw error;
      });
  }
  return fullEmojiPickerPromise;
}

export async function preloadEmojiPicker(locale?: Locale): Promise<void> {
  if (typeof window === "undefined") return;
  try {
    const mod = await loadFullEmojiPickerModule();
    if (locale) {
      const preloadLocale = loadedPreloadEmojiLocaleData ?? mod.preloadEmojiLocaleData;
      if (typeof preloadLocale === "function") await preloadLocale(locale);
    }
  } catch {
    // 先読みの失敗は無視し、開いたときに通常どおり読み込む。
  }
}

export function isEmojiPickerLoaded(): boolean {
  return loadedFullEmojiPicker !== null;
}

// Load the full dataset only on demand or during browser idle, never during server rendering.
const FullEmojiPicker = dynamic(loadFullEmojiPickerModule, {
  ssr: false,
  loading: () => <EmojiLoading />,
});

function EmojiLoading() {
  const t = useT();
  return <div className="emoji-picker-loading" role="status">{t("Loading emoji…")}</div>;
}

export function randomOf<T>(items: readonly T[]) {
  return items[Math.floor(Math.random() * items.length)];
}

// 外側クリックと Esc で閉じる小さなポップオーバー。開閉ボタン自身のクリックは外側扱いにしない。
// trigger を渡すとその 1 つだけを開閉ボタンとして扱う（同じ画面に開閉ボタンが複数あるとき、別のボタンは外側のクリックにする）。
// 開いたらダイアログへフォーカスを移し、閉じたときにフォーカスが行き場を失っていれば開閉ボタンへ戻す。
export function Popover({ className, label, style, trigger, onClose, children }: {
  className: string;
  label?: string;
  style?: CSSProperties;
  trigger?: { current: HTMLElement | null };
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });
  useEffect(() => {
    function onDown(event: MouseEvent) {
      const target = event.target as HTMLElement;
      const onTrigger = trigger ? !!trigger.current?.contains(target) : !!target.closest("[data-popover-trigger]");
      if (!ref.current?.contains(target) && !onTrigger) closeRef.current();
    }
    function onKey(event: globalThis.KeyboardEvent) { if (event.key === "Escape") closeRef.current(); }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    const opener = trigger?.current ?? (document.activeElement as HTMLElement | null);
    ref.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      // ほかの入力欄をクリックして閉じた場合はそのフォーカスを奪わない。
      setTimeout(() => { if (opener?.isConnected && (!document.activeElement || document.activeElement === document.body)) opener.focus({ preventScroll: true }); });
    };
  }, [trigger]);
  return <div ref={ref} className={`notes-popover ${className}`} style={style} role="dialog" aria-label={label} tabIndex={-1}>{children}</div>;
}

// 端末の「戻る」でアプリを閉じず、選択画面だけを閉じる（サイドバーが抽屉になる 64rem 未満で有効）。
// 抽屉の上に重なっても、Esc と「戻る」は先にこちらだけを閉じる。
// ポップオーバーの開閉ではなく、常に描画されている側（開閉ボタンを持つコンポーネント）で呼ぶ。
export function usePickerBackToClose(open: boolean, onClose: () => void) {
  const drawerLayout = useMediaQuery(DRAWER_MEDIA_QUERY);
  useBackToClose(open && drawerLayout, onClose);
}

// 絵文字の一覧。ポップオーバーの中にも、プロフィールのように画面の中にもそのまま置ける。
// 選ぶと閉じ、Random は開いたまま、Remove は null を返して閉じる。
export function EmojiPickerBody({ current, removeLabel, hideRemove = false, onChange, onClose }: {
  current: string | null;
  removeLabel?: string;
  hideRemove?: boolean;
  onChange: (icon: string | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [Loaded] = useState<ComponentType<FullEmojiPickerProps> | null>(() => loadedFullEmojiPicker);
  const Picker = Loaded ?? FullEmojiPicker;
  return <Picker current={current} removeLabel={removeLabel ?? t("Remove")} hideRemove={hideRemove} onChange={onChange} onClose={onClose} />;
}

// Notion 風の絵文字選択ポップオーバー。
// 上部 1 行に左タブ（allowUpload 時は Emoji / Upload）と右の Remove をすっきり配置する。
export function EmojiPopover({ current, className, style, trigger, allowUpload = false, onChange, onClose }: {
  current: string | null;
  className: string;
  style?: CSSProperties;
  trigger?: { current: HTMLElement | null };
  allowUpload?: boolean;
  onChange: (icon: string | null) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<"emoji" | "upload">("emoji");
  const emoji = isUploadedNoteIcon(current) ? null : current;
  return (
    <Popover className={`nf-emoji-popover ${className}`} label={t("Choose an emoji")} style={style} trigger={trigger} onClose={onClose}>
      <div className="nf-emoji-popover-header">
        {allowUpload ? (
          <div className="nf-emoji-tabs" role="tablist">
            {(["emoji", "upload"] as const).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                className={`nf-emoji-tab${tab === key ? " is-active" : ""}`}
                onClick={() => setTab(key)}
              >
                {key === "emoji" ? t("Emoji") : t("Upload")}
              </button>
            ))}
          </div>
        ) : (
          <span className="nf-emoji-header-label">{t("Emoji")}</span>
        )}
        <button
          type="button"
          className="nf-emoji-remove-btn"
          onClick={() => { onChange(null); onClose(); }}
        >
          {t("Remove")}
        </button>
      </div>
      {allowUpload && tab === "upload"
        ? <IconUploadBody onChange={onChange} onClose={onClose} />
        : <EmojiPickerBody current={emoji} hideRemove onChange={onChange} onClose={onClose} />}
    </Popover>
  );
}

// アイコンは最大でも 70px ほどで表示するので、長辺 280px に縮めてから送る（一覧で何 MB もの元画像を読まない）。
// GIF（動き）と、縮められないもの・縮めると大きくなるものは元のまま送る。
const ICON_IMAGE_SIDE = 280;
async function shrinkIconImage(file: File): Promise<File> {
  if (file.type === "image/gif" || typeof createImageBitmap !== "function") return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, ICON_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return blob && blob.size < file.size ? new File([blob], file.name.replace(/\.[^.]+$/, "") + ".png", { type: "image/png" }) : file;
  } catch { return file; }
}

// アイコン用の画像をアップロードする。カバーと同じ API・同じ保存先（形式と 4 MB の上限も同じ）。
function IconUploadBody({ onChange, onClose }: { onChange: (icon: string | null) => void; onClose: () => void }) {
  const t = useT();
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // 選択画面を閉じた後に届いた結果で、アイコンを変えない。
  const uploadRef = useRef<AbortController | null>(null);
  useEffect(() => () => uploadRef.current?.abort(), []);

  async function upload(file: File) {
    setError("");
    if (file.size > MAX_COVER_BYTES) { setError(msg("Images must be 4 MB or smaller.")); return; }
    const identityRev = getIdentityRevision();
    if (!isIdentityCurrent(identityRev)) return;
    uploadRef.current?.abort();
    const controller = new AbortController();
    uploadRef.current = controller;
    setUploading(true);
    try {
      const body = new FormData();
      body.append("file", await shrinkIconImage(file));
      if (controller.signal.aborted || !isIdentityCurrent(identityRev)) return;
      const response = await fetch("/api/pages/covers", { method: "POST", body, signal: controller.signal });
      const data = await response.json().catch(() => ({}));
      if (controller.signal.aborted || !isIdentityCurrent(identityRev)) return;
      // 容量の上限なら、ノートの画面に案内も出す（ここには理由の文を出す）。
      const storage = storageLimitFromUpload(response.status, data);
      if (storage) throw storage;
      if (!response.ok || typeof data.cover !== "string") throw new Error(data.error || msg("Upload failed. Try again."));
      if (!controller.signal.aborted && isIdentityCurrent(identityRev)) { onChange(data.cover); onClose(); }
    } catch (caught) {
      if (!controller.signal.aborted && isIdentityCurrent(identityRev)) setError(caught instanceof Error ? caught.message : msg("Upload failed. Try again."));
    } finally { if (uploadRef.current === controller) { uploadRef.current = null; setUploading(false); } }
  }

  function onDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    if (!uploading) setDragging(true);
  }

  function onDragLeave(event: DragEvent<HTMLDivElement>) {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (uploading) return;
    const file = event.dataTransfer.files?.[0];
    if (file) void upload(file);
  }

  return (
    <div className="nf-emoji-upload">
      <div
        className={`nf-emoji-upload-dropzone${dragging ? " is-dragging" : ""}`}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <div className="nf-emoji-upload-badge" aria-hidden="true">
          <Upload size={18} strokeWidth={1.8} />
        </div>
        <button
          type="button"
          className="nf-emoji-upload-cta"
          disabled={uploading}
          onClick={() => fileRef.current?.click()}
        >
          {uploading ? t("Uploading…") : t("Upload an image")}
        </button>
        <p className="nf-emoji-upload-hint">
          {t("Square images of at least 280 × 280 pixels work best. JPEG, PNG, WebP or GIF, up to 4 MB.")}
        </p>
      </div>
      {error && <p className="nf-emoji-upload-error" role="alert">{t(error)}</p>}
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
    </div>
  );
}

export type FloatingPosition = { top: number; left: number; width: number };

const POPOVER_DESKTOP_WIDTH = 472;
const POPOVER_DESKTOP_HEIGHT = 460;

// 押したボタンの位置から、画面内に収まる選択画面の位置を求める。下に入らなければボタンの上に出す。
export function floatingPositionFor(anchor: DOMRect): FloatingPosition {
  const margin = 12;
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const viewportHeight = viewport?.height ?? window.innerHeight;
  const viewportWidth = viewport?.width ?? window.innerWidth;
  const height = Math.min(POPOVER_DESKTOP_HEIGHT, viewportHeight - margin * 2);
  const width = Math.min(POPOVER_DESKTOP_WIDTH, viewportWidth - margin * 2);
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const preferredLeft = rtl ? anchor.right - width : anchor.left;
  const left = Math.max(viewportLeft + margin, Math.min(preferredLeft, viewportLeft + viewportWidth - width - margin));
  const below = anchor.bottom + 6;
  const preferredTop = below + height <= viewportTop + viewportHeight - margin ? below : anchor.top - height - 6;
  const top = Math.max(viewportTop + margin, Math.min(preferredTop, viewportTop + viewportHeight - height - margin));
  return { top, left, width };
}

// スクロールする一覧（サイドバーなど）の中のボタンから開く選択画面。裁ち切られないよう body に固定位置で出す。
// 位置は開いた時点で決めるので、一覧がスクロールされたり画面サイズが変わったら閉じる。
export function FloatingEmojiPopover({ position, trigger, current, allowUpload = false, onChange, onClose }: {
  position: FloatingPosition;
  trigger: { current: HTMLElement | null };
  current: string | null;
  allowUpload?: boolean;
  onChange: (icon: string | null) => void;
  onClose: () => void;
}) {
  const [livePosition, setLivePosition] = useState(position);
  const [availableHeight, setAvailableHeight] = useState(() => Math.max(80, (window.visualViewport?.height ?? window.innerHeight) - 68));
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; });
  useEffect(() => {
    const width = window.innerWidth;
    // 幅が変わったときだけ閉じる（アドレスバーの出し入れによる高さだけの変化では閉じない）。
    const reposition = () => {
      if (trigger.current) setLivePosition(floatingPositionFor(trigger.current.getBoundingClientRect()));
      setAvailableHeight(Math.max(80, (window.visualViewport?.height ?? window.innerHeight) - 68));
    };
    const onResize = () => { if (window.innerWidth !== width) closeRef.current(); else reposition(); };
    window.addEventListener("resize", onResize);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", reposition);
    // スクロールは子要素のものも拾う（capture）。選択画面自身の中のスクロールでは閉じない。
    const onScroll = (event: Event) => {
      if (!(event.target as Element | null)?.closest?.(".chat-floating-picker")) closeRef.current();
    };
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", onResize);
      viewport?.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [trigger]);
  return createPortal(
    <EmojiPopover className="chat-floating-picker" style={{ ...livePosition, "--emoji-picker-available-height": `${availableHeight}px` } as CSSProperties} trigger={trigger} current={current} allowUpload={allowUpload} onChange={onChange} onClose={onClose} />,
    document.body,
  );
}
