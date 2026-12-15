"use client";

import { Check, ChevronDown, Flag, ImagePlus, LoaderCircle, RefreshCw, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { GuestLimitPrompt, UpgradePrompt } from "@/components/guest-limit-prompt";
import { ImageGenerationStage } from "@/components/paper-artist";
import { useT } from "@/components/i18n-provider";
import { useAccount } from "@/lib/account-store";
import { localizeSystemText } from "@/lib/i18n/translate";
import { isImeKeyEvent } from "@/lib/ime";
import { nativeCanShowUsageLimit, postToNative } from "@/lib/native-bridge";
import { generatePageImage, PAGE_IMAGE_SIZES, type GenerateImageSize, type PageImage } from "@/lib/page-images";
import type { PageKind } from "@/lib/page-kinds";
import { keepRejectedDraft, savePendingDraft, takePendingDraft, useKeepDraftOnLeave } from "@/lib/pending-draft";
import { useBackToClose } from "@/lib/use-back-to-close";
import { getIdentityRevision, isIdentityCurrent, subscribeCrossTabIdentityChange } from "@/lib/web-identity";
import { StorageLimitError, UsageLimitError } from "@/lib/usage-plans";

// ワークスペース（ノート・ホワイトボード・スライド）共通の AI 画像生成ダイアログ。
// 生成中・失敗（入力を保持して再試行可能）・成功プレビューからの挿入（または差し替え）・不適切な生成画像の通報までを一貫した UI で扱う。
export function WorkspaceImageDialog({
  pageId,
  pageKind,
  embedded = false,
  mode = "insert",
  defaultSize = "auto",
  referenceImage,
  onInsert,
  onClose,
}: {
  pageId: string;
  pageKind: PageKind;
  embedded?: boolean;
  mode?: "insert" | "replace";
  defaultSize?: GenerateImageSize;
  referenceImage?: { blob: Blob; previewUrl: string };
  onInsert: (image: PageImage) => void;
  onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const sizeLabelId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const feedbackRef = useRef<HTMLDivElement>(null);
  const sizeTriggerRef = useRef<HTMLButtonElement>(null);
  const sizeMenuRef = useRef<HTMLDivElement>(null);
  const pointerDownInsideRef = useRef(false);
  const [sizeMenuOpen, setSizeMenuOpen] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const insertButtonRef = useRef<HTMLButtonElement>(null);
  const { account } = useAccount();
  const isSketch = Boolean(referenceImage);
  const draftScope = `${isSketch ? "workspace-sketch-image" : "workspace-image"}:${pageKind}:${pageId}`;
  const [prompt, setPrompt] = useState(() => takePendingDraft(draftScope));
  const [size, setSize] = useState<GenerateImageSize>(defaultSize);
  const [generation, setGeneration] = useState<"idle" | "pending" | "failed">("idle");
  const busy = generation === "pending";
  const [error, setError] = useState("");
  const [usageLimit, setUsageLimit] = useState<UsageLimitError | null>(null);
  const [preview, setPreview] = useState<PageImage | null>(null);
  const [previewStatus, setPreviewStatus] = useState<"loading" | "ready" | "error">("loading");
  const [reportOpen, setReportOpen] = useState(false);
  const [reportReason, setReportReason] = useState("");
  const [reportState, setReportState] = useState<"idle" | "sending" | "sent">("idle");
  const [reportError, setReportError] = useState("");
  const limitHitRef = useRef(Boolean(prompt));
  const previewRef = useRef<PageImage | null>(preview);
  const dialogMountedRef = useKeepDraftOnLeave(draftScope, () => (limitHitRef.current ? prompt : null), { persistent: embedded });

  useEffect(() => {
    previewRef.current = preview;
  }, [preview]);

  useEffect(() => {
    if (dialogRef.current && !dialogRef.current.open) dialogRef.current.showModal();
    if (window.matchMedia("(pointer: coarse)").matches) {
      dialogRef.current?.focus({ preventScroll: true });
    } else {
      textareaRef.current?.focus();
    }
  }, []);

  function closeSizeMenu() {
    setSizeMenuOpen(false);
    sizeTriggerRef.current?.focus({ preventScroll: true });
  }

  useBackToClose(true, () => (busy ? false : onClose()));
  useBackToClose(sizeMenuOpen, closeSizeMenu);

  useLayoutEffect(() => {
    const trigger = sizeTriggerRef.current;
    const menu = sizeMenuRef.current;
    if (!sizeMenuOpen || !trigger || !menu) return;

    // Keep the menu in the modal top layer, outside the scrolling body.
    const rect = trigger.getBoundingClientRect();
    const gap = 6;
    const edge = 8;
    const above = rect.top - gap - edge;
    const below = window.innerHeight - rect.bottom - gap - edge;
    const flip = menu.offsetHeight > below && above > below;
    const left = getComputedStyle(trigger).direction === "rtl" ? rect.right - menu.offsetWidth : rect.left;
    menu.style.left = `${Math.max(edge, Math.min(left, window.innerWidth - menu.offsetWidth - edge))}px`;
    menu.style.maxHeight = `${Math.max(0, flip ? above : below)}px`;
    menu.style.top = `${flip ? rect.top - gap - menu.offsetHeight : rect.bottom + gap}px`;
    const active = menu.querySelector<HTMLElement>('[aria-checked="true"]');
    active?.focus({ preventScroll: true });
    if (active) {
      const top = active.offsetTop;
      const bottom = top + active.offsetHeight;
      if (bottom > menu.scrollTop + menu.clientHeight) menu.scrollTop = bottom - menu.clientHeight;
      else if (top < menu.scrollTop) menu.scrollTop = top;
    }

    function dismiss(event: Event) {
      if (event.target instanceof Node && menu?.contains(event.target)) return;
      closeSizeMenu();
    }
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
    };
  }, [sizeMenuOpen]);

  useEffect(() => {
    if (!embedded || !limitHitRef.current) return;
    savePendingDraft(draftScope, prompt, { persistent: true });
  }, [embedded, draftScope, prompt]);

  useEffect(() => {
    if (!preview || generation !== "idle" || previewStatus !== "ready" || sizeMenuRef.current) return;
    if (window.matchMedia("(pointer: coarse)").matches) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== dialogRef.current) return;
    insertButtonRef.current?.focus({ preventScroll: true });
  }, [preview, generation, previewStatus]);

  const showGuestPrompt = !embedded && usageLimit?.tier === "guest" && Boolean(account?.configured && !account.user);
  const showUpgradePrompt = !embedded && usageLimit?.tier === "member" && Boolean(account?.billing && account.user);
  const limitFallbackMessage = usageLimit && !showGuestPrompt && !showUpgradePrompt ? usageLimit.message : "";
  const hasFeedback = Boolean(error || limitFallbackMessage || showGuestPrompt || showUpgradePrompt);

  useEffect(() => {
    if (!hasFeedback) return;
    const body = bodyRef.current;
    const feedback = feedbackRef.current;
    if (!body || !feedback) return;
    const bodyRect = body.getBoundingClientRect();
    const fbRect = feedback.getBoundingClientRect();
    if (fbRect.bottom > bodyRect.bottom || fbRect.top < bodyRect.top) {
      const target = body.scrollTop + (fbRect.top - bodyRect.top) - 12;
      const maxScroll = Math.max(0, body.scrollHeight - body.clientHeight);
      body.scrollTop = Math.min(maxScroll, Math.max(0, target));
    }
  }, [hasFeedback, error, limitFallbackMessage, usageLimit]);

  useEffect(() => {
    if (embedded) return;
    return subscribeCrossTabIdentityChange(() => { limitHitRef.current = false; });
  }, [embedded]);

  async function generate() {
    const trimmed = prompt.trim();
    if ((!trimmed && !isSketch) || busy) return;
    const identityRev = getIdentityRevision();
    const sameIdentity = () => embedded || isIdentityCurrent(identityRev);
    if (!sameIdentity()) return;
    setSizeMenuOpen(false);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    setGeneration("pending");
    setError("");
    setUsageLimit(null);
    setReportOpen(false);
    setReportError("");
    try {
      const image = referenceImage
        ? await generatePageImage(trimmed, size, { referenceImage: referenceImage.blob })
        : await generatePageImage(trimmed, size);
      if (!sameIdentity() || !dialogMountedRef.current) return;
      limitHitRef.current = false;
      savePendingDraft(draftScope, "", { persistent: embedded });
      setGeneration("idle");
      previewRef.current = image;
      setPreviewStatus("loading");
      setPreview(image);
      setReportState("idle");
      setReportReason("");
    } catch (caught) {
      if (!sameIdentity()) return;
      // A previous preview may still be usable. Don't reveal or focus it as a new result.
      if (dialogMountedRef.current) setGeneration("failed");
      if (caught instanceof StorageLimitError) {
        limitHitRef.current = true;
        savePendingDraft(draftScope, prompt, { persistent: embedded });
        // すでに生成済みのプレビューがあるなら閉じずに残し、そのまま挿入できるようにする。
        if (previewRef.current) {
          setError(caught.message);
        } else {
          onClose();
        }
      } else if (caught instanceof UsageLimitError) {
        limitHitRef.current = true;
        if (!dialogMountedRef.current) {
          keepRejectedDraft(draftScope, trimmed, { persistent: embedded });
          return;
        }
        if (embedded) savePendingDraft(draftScope, prompt, { persistent: true });
        if (embedded) {
          if (nativeCanShowUsageLimit()) {
            postToNative({ type: "usageLimit", tier: caught.tier, kind: "image", pageId });
          }
          setError(caught.message);
        } else {
          setUsageLimit(caught);
        }
      } else if (typeof caught === "object" && caught !== null && "name" in caught && (caught as { name?: unknown }).name === "AbortError") {
        // Explicit user cancellation (e.g. declining third-party AI consent): stay idle with prompt intact.
      } else {
        setError(caught instanceof Error ? caught.message : t("Could not create the image. Try again."));
      }
    }
  }

  async function submitReport() {
    if (!preview?.reportToken || reportState === "sending") return;
    const targetUrl = preview.url;
    setReportState("sending");
    setReportError("");
    try {
      const response = await fetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pageId,
          reportToken: preview.reportToken,
          reason: reportReason.trim(),
        }),
      });
      const data = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(data?.error || t("Could not send the report."));
      // 再生成で別のプレビューに切り替わった後に届いた旧応答は無視する。
      if (dialogMountedRef.current && previewRef.current?.url === targetUrl) setReportState("sent");
    } catch (caught) {
      if (dialogMountedRef.current && previewRef.current?.url === targetUrl) {
        setReportState("idle");
        setReportError(caught instanceof Error ? caught.message : t("Could not send the report."));
      }
    }
  }

  function confirmInsert() {
    if (!preview || busy || previewStatus !== "ready") return;
    // 再生成で上限に達した未生成プロンプトがある場合は、前のプレビューを挿入しても下書きを消さず保持する。
    if (!limitHitRef.current) {
      savePendingDraft(draftScope, "", { persistent: embedded });
    }
    onInsert(preview);
    onClose();
  }

  const primaryInsertLabel = mode === "replace" ? t("Replace") : t("Insert");
  const canGenerate = !busy && (isSketch || Boolean(prompt.trim()));
  const selectedSize = PAGE_IMAGE_SIZES.find((option) => option.key === size)!;
  const dialogHeading = isSketch ? t("Turn sketch into image") : t("Generate an image");

  return (
    <dialog
      ref={dialogRef}
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        if (sizeMenuOpen) closeSizeMenu();
        else if (!busy) onClose();
      }}
      onClickCapture={(event) => {
        if (!sizeMenuOpen || sizeMenuRef.current?.contains(event.target as Node) || sizeTriggerRef.current?.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        closeSizeMenu();
      }}
      onPointerDown={(event) => {
        if (event.target !== event.currentTarget) {
          pointerDownInsideRef.current = true;
          return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        pointerDownInsideRef.current = event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
      }}
      onPointerCancel={() => {
        pointerDownInsideRef.current = false;
      }}
      onClick={(event) => {
        const startedInside = pointerDownInsideRef.current;
        pointerDownInsideRef.current = false;
        if (startedInside || busy || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
          onClose();
        }
      }}
      onKeyDown={(event) => {
        // ダイアログ内の Delete や矢印キーなどが背後のスライド・ノートエディターのショートカットへ伝播しないように止める。
        if (event.key !== "Escape") event.stopPropagation();
      }}
      aria-labelledby={titleId}
      className="notes-dialog ws-image-dialog"
    >
      <header className="ws-image-header">
        <h2 id={titleId}>{dialogHeading}</h2>
        <button type="button" className="notion-icon-button grid" aria-label={t("Close")} title={t("Close")} disabled={busy} onClick={onClose}>
          <X size={17} aria-hidden="true" />
        </button>
      </header>

      <div ref={bodyRef} className="ws-image-body">
        {(busy || preview) && (
          <div className="ws-image-stage">
            {!busy && previewStatus === "error" ? (
              <button type="button" className="image-load-retry" onClick={() => setPreviewStatus("loading")}>
                <RefreshCw size={16} aria-hidden="true" />{t("Retry")}
              </button>
            ) : (
              <ImageGenerationStage busy={busy} ready={previewStatus === "ready"} failed={generation === "failed"}>
                {preview && (
                  /* eslint-disable-next-line @next/next/no-img-element -- Private workspace file. */
                  <img
                    key={preview.url}
                    src={preview.url}
                    alt={preview.prompt || t("Generated image")}
                    className="ws-image-preview"
                    data-loaded={previewStatus === "ready"}
                    onLoad={() => setPreviewStatus("ready")}
                    onError={() => setPreviewStatus("error")}
                  />
                )}
              </ImageGenerationStage>
            )}
          </div>
        )}

        {!busy && preview && (
          <>
            {((previewStatus === "ready" && preview.modelLabel) || preview.reportToken) && (
              <div className="ws-image-preview-meta">
                {previewStatus === "ready" && preview.modelLabel && (
                  <div className="image-model-caption">{t("Generated by {model}", { model: preview.modelLabel })}</div>
                )}
                {preview.reportToken && (reportState === "sent" ? (
                  <span className="ws-image-report-sent" role="status">{t("Report sent")} · {t("Thanks. We’ll review this image.")}</span>
                ) : (
                  <button
                    type="button"
                    className="ws-image-report-link"
                    aria-expanded={reportOpen}
                    onClick={() => { setReportOpen((open) => !open); setReportError(""); }}
                  >
                    <Flag size={13} aria-hidden="true" />
                    <span>{t("Report image")}</span>
                  </button>
                ))}
              </div>
            )}
            {reportOpen && reportState !== "sent" && (
              <form
                className="ws-image-report-box"
                onSubmit={(event) => { event.preventDefault(); void submitReport(); }}
              >
                <p className="ws-image-report-hint">{t("Tell us what’s wrong with this AI-generated image (optional).")}</p>
                <textarea
                  dir="auto"
                  className="notes-dialog-input ws-image-report-input"
                  rows={2}
                  maxLength={1000}
                  value={reportReason}
                  aria-label={t("Reason")}
                  onChange={(event) => setReportReason(event.target.value)}
                />
                {reportError && <p role="alert" className="ws-image-error">{localizeSystemText(reportError, t)}</p>}
                <div className="ws-image-report-actions">
                  <button type="button" className="notion-button" disabled={reportState === "sending"} onClick={() => setReportOpen(false)}>{t("Cancel")}</button>
                  <button type="submit" className="notion-button notion-button-primary" disabled={reportState === "sending"}>{t("Send report")}</button>
                </div>
              </form>
            )}
          </>
        )}

        <form className="ws-image-composer" onSubmit={(event) => { event.preventDefault(); void generate(); }}>
          {referenceImage && (
            <div className={`ws-image-reference${busy || preview ? " is-compact" : ""}`}>
              {/* eslint-disable-next-line @next/next/no-img-element -- Local PNG exported from the whiteboard selection. */}
              <img src={referenceImage.previewUrl} alt="" />
              <span>{t("Selected sketch")}</span>
            </div>
          )}
          <textarea
            ref={textareaRef}
            className="ws-image-textarea"
            dir="auto"
            rows={preview || isSketch ? 2 : 3}
            maxLength={4000}
            value={prompt}
            disabled={busy}
            aria-label={t("Image description")}
            placeholder={isSketch
              ? t("Optional: watercolor illustration, clean 3D render, architectural diagram…")
              : t("A watercolor illustration of a lighthouse at dawn")}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || isImeKeyEvent(event.nativeEvent)) return;
              if (!event.metaKey && !event.ctrlKey && window.matchMedia("(hover: none) and (pointer: coarse)").matches) return;
              event.preventDefault();
              if (canGenerate) void generate();
            }}
          />
          <div className="ws-image-composer-bar">
            <button
              ref={sizeTriggerRef}
              type="button"
              className={`ws-image-size${size !== "auto" ? " is-custom" : ""}`}
              aria-label={t("Aspect ratio")}
              aria-describedby={sizeLabelId}
              aria-haspopup="menu"
              aria-expanded={sizeMenuOpen}
              disabled={busy}
              onClick={() => setSizeMenuOpen(!sizeMenuOpen)}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                setSizeMenuOpen(true);
              }}
            >
              <span className={`ws-image-ratio is-${size}`} aria-hidden="true" />
              <span id={sizeLabelId}>{t(selectedSize.label)}</span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
            <button type="submit" className={`notion-button${preview ? "" : " notion-button-primary"}`} disabled={!canGenerate}>
              {busy ? <LoaderCircle className="motion-safe:animate-spin" size={15} aria-hidden="true" />
                : preview ? <RefreshCw size={15} aria-hidden="true" /> : <ImagePlus size={16} aria-hidden="true" />}
              <span>{busy ? t("Generating…") : preview ? t("Generate again") : t("Generate")}</span>
            </button>
          </div>
        </form>

        {/* メールログインの入力フォームを画像生成フォームに入れ子にしないよう、上限の案内は form の外に出す。 */}
        {hasFeedback && (
          <div ref={feedbackRef}>
            {showGuestPrompt && <GuestLimitPrompt kind="image" onClose={() => setUsageLimit(null)} onBeforeSignIn={() => savePendingDraft(draftScope, prompt)} />}
            {showUpgradePrompt && <UpgradePrompt kind="image" onClose={() => setUsageLimit(null)} onBeforeUpgrade={() => savePendingDraft(draftScope, prompt)} />}
            {(error || limitFallbackMessage) && (
              <p role="alert" className="ws-image-error">{localizeSystemText(error || limitFallbackMessage, t)}</p>
            )}
          </div>
        )}
      </div>

      {preview && (
        <footer className="ws-image-footer">
          <button
            ref={insertButtonRef}
            type="button"
            className="notion-button notion-button-primary"
            disabled={busy || previewStatus !== "ready"}
            onClick={confirmInsert}
          >
            <Check size={15} aria-hidden="true" />
            <span>{primaryInsertLabel}</span>
          </button>
        </footer>
      )}

      {sizeMenuOpen && (
        <div
          ref={sizeMenuRef}
          className="ws-image-size-menu"
          role="menu"
          aria-label={t("Aspect ratio")}
          onKeyDown={(event) => {
            if (event.key === "Tab") { closeSizeMenu(); return; }
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
            const index = items.indexOf(event.target as HTMLButtonElement);
            let next: number;
            switch (event.key) {
              case "Home": next = 0; break;
              case "End": next = items.length - 1; break;
              case "ArrowUp": next = (index + items.length - 1) % items.length; break;
              case "ArrowDown": next = (index + 1) % items.length; break;
              default: return;
            }
            event.preventDefault();
            items[next]?.focus();
          }}
        >
          {PAGE_IMAGE_SIZES.map((option) => (
            <button
              key={option.key}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={size === option.key}
              onClick={() => { setSize(option.key); closeSizeMenu(); }}
            >
              <span className={`ws-image-ratio is-${option.key}`} aria-hidden="true" />
              <span>{t(option.label)}</span>
              {option.ratio && <span dir="ltr">{option.ratio}</span>}
              {size === option.key && <Check size={16} aria-hidden="true" />}
            </button>
          ))}
        </div>
      )}
    </dialog>
  );
}
