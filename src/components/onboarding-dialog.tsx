"use client";

import {
  ArrowLeft, ArrowRight, Check, FilePenLine, FileText, Globe, Image as ImageIcon,
  Paperclip, Plus, Presentation, Shapes, Undo2,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n, useT } from "@/components/i18n-provider";
import { Mascot } from "@/components/mascot";
import { msg } from "@/lib/i18n/translate";
import { isImeKeyEvent } from "@/lib/ime";
import { nextOnboardingStep, ONBOARDING_STEP_COUNT, prevOnboardingStep } from "@/lib/onboarding";
import { useBackToClose } from "@/lib/use-back-to-close";
import "./onboarding-dialog.css";

function ChatPreview() {
  return (
    <div className="guide-chat">
      <Mascot state="idle" size={120} />
      <span className="guide-chip"><Globe /></span>
      <span className="guide-chip"><ImageIcon /></span>
      <span className="guide-chip"><Paperclip /></span>
    </div>
  );
}

function WorkspacePreview() {
  const t = useT();
  return (
    <>
      <div className="guide-pages">
        <span><FileText />{t("Notes")}</span>
        <span><Shapes />{t("Whiteboards")}</span>
        <span><Presentation />{t("Slides")}</span>
      </div>
      <span className="guide-save"><Check size={15} />{t("Save to page")}</span>
    </>
  );
}

function EditPreview() {
  const t = useT();
  return (
    <div className="guide-edit">
      <div><FilePenLine size={20} /><i /></div>
      <i />
      <div className="guide-add"><Plus size={15} /><i /></div>
      <div className="guide-pills">
        <span><Check size={14} />{t("Apply")}</span>
        <span><Undo2 size={14} className="rtl-mirror" />{t("Undo")}</span>
      </div>
    </div>
  );
}

const steps = [
  {
    title: msg("Chat with anything"),
    description: msg("Switch models, search the web, generate images, or attach files — start right away, no sign-in needed."),
    Preview: ChatPreview,
  },
  {
    title: msg("Keep it in your Workspace"),
    description: msg("Create notes, whiteboards, and slides in one place, or turn any reply or chat into a structured page."),
    Preview: WorkspacePreview,
  },
  {
    title: msg("Edit pages with AI"),
    description: msg("Attach pages to your chat, or ask AI inside any page to propose edits you can apply or undo in one tap."),
    Preview: EditPreview,
  },
];

export default function OnboardingDialog({ onClose }: { onClose: () => void }) {
  const { t, dir } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const [step, setStep] = useState(0);
  const { title, description, Preview } = steps[step];
  const last = step === ONBOARDING_STEP_COUNT - 1;
  const titleId = useId();
  const descriptionId = useId();

  useBackToClose(true, onClose);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    dialog?.focus();
  }, []);

  useEffect(() => {
    content.current?.scrollTo(0, 0);
    // Back and Skip can disappear when changing steps with the keyboard.
    if (document.activeElement === document.body) ref.current?.focus();
  }, [step]);

  return createPortal(
    <dialog ref={ref} className="notes-dialog onboarding-dialog" tabIndex={-1}
      aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClose={onClose}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const r = event.currentTarget.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose();
      }}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || isImeKeyEvent(event.nativeEvent)) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const forward = (event.key === "ArrowRight") !== (dir === "rtl");
        const next = forward ? nextOnboardingStep(step) : prevOnboardingStep(step);
        if (event.target instanceof HTMLElement && event.target.closest(".guide-dots")) {
          event.currentTarget.querySelectorAll<HTMLButtonElement>(".guide-dots button")[next]?.focus();
        }
        setStep(next);
      }}
      onTouchStart={(event) => {
        const touch = event.touches[0];
        start.current = event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null;
      }}
      onTouchCancel={() => { start.current = null; }}
      onTouchEnd={(event) => {
        const origin = start.current;
        start.current = null;
        if (!origin) return;
        const touch = event.changedTouches[0];
        const dx = touch.clientX - origin.x;
        const dy = touch.clientY - origin.y;
        if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
        setStep((dx < 0) !== (dir === "rtl") ? nextOnboardingStep : prevOnboardingStep);
      }}>
      <div className="guide-content" ref={content} aria-live="polite" aria-atomic="true">
        <div className="guide-stage" key={step} aria-hidden="true"><Preview /></div>
        <div className="guide-copy">
          <h2 id={titleId}>{t(title)}</h2>
          <p id={descriptionId}>{t(description)}</p>
        </div>
      </div>
      <div className="guide-dots">
        {steps.map(({ title }, index) => (
          <button type="button" key={title} onClick={() => setStep(index)}
            aria-current={index === step ? "step" : undefined}
            aria-label={t("Step {current} of {total}", { current: index + 1, total: ONBOARDING_STEP_COUNT })} />
        ))}
      </div>
      <div className="guide-actions">
        {step > 0 && <button type="button" onClick={() => setStep(prevOnboardingStep)}>
          <ArrowLeft size={17} className="rtl-mirror" aria-hidden="true" />{t("Back")}
        </button>}
        {!last && <button type="button" onClick={onClose}>{t("Skip")}</button>}
        <button type="button" className="guide-next" onClick={() => last ? onClose() : setStep(nextOnboardingStep)}>
          {last ? t("Get started") : t("Continue")}
          {!last && <ArrowRight size={17} className="rtl-mirror" aria-hidden="true" />}
        </button>
      </div>
    </dialog>, document.body,
  );
}
