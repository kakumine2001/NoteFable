"use client";

import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import type { AutoApply } from "@/lib/ai-auto-apply";
import { LazyConfirmDialog } from "@/lib/lazy-dialogs";
import "./page-approval.css";

export function PageApproval({ mode, onChange }: { mode: AutoApply; onChange: (value: AutoApply) => void }) {
  const t = useT();
  const select = useRef<HTMLSelectElement>(null);
  const [confirm, setConfirm] = useState(false);
  const close = () => {
    setConfirm(false);
    queueMicrotask(() => select.current?.focus({ preventScroll: true }));
  };
  const labels = { ask: t("Always ask"), smart: t("Smart approval"), auto: t("Auto-execute") };
  const current = mode === true ? "auto" : mode === "smart" ? "smart" : "ask";

  return <>
    <span className={`note-ai-auto page-approval${mode ? " is-active" : ""}`}>
      <span aria-hidden="true" className="note-ai-auto-label">{labels[current]}</span>
      <ChevronDown size={14} aria-hidden="true" />
      <select ref={select} aria-label={t("AI approval")} value={current} onChange={event => {
        const value = event.currentTarget.value;
        if (value === "auto") setConfirm(true);
        else onChange(value === "smart" ? "smart" : false);
      }}>
        <option value="ask">{labels.ask}</option>
        <option value="smart">{labels.smart}</option>
        <option value="auto">{labels.auto}</option>
      </select>
    </span>
    {confirm && <LazyConfirmDialog
      title={t("Enable auto-execute?")}
      body={t("AI can delete or overwrite content on this page and create new pages without asking. This setting applies to all pages of this type on this device.")}
      confirmLabel={labels.auto} error="" onLazyDismiss={close} onClose={close}
      onConfirm={async () => { onChange(true); return true; }}
    />}
  </>;
}
