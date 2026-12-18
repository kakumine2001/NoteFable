"use client";

import { Check, ChevronDown } from "lucide-react";
import { useId, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import type { AutoApply } from "@/lib/ai-auto-apply";
import { LazyConfirmDialog } from "@/lib/lazy-dialogs";
import "./page-approval.css";

export function PageApproval({ mode, phone, onChange }: { mode: AutoApply; phone: boolean; onChange: (value: AutoApply) => void }) {
  const t = useT();
  const id = useId();
  const select = useRef<HTMLSelectElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [confirm, setConfirm] = useState(false);
  const focus = () => (select.current ?? trigger.current)?.focus({ preventScroll: true });
  const close = () => {
    setConfirm(false);
    queueMicrotask(focus);
  };
  const options = [
    { key: "ask", value: false, label: t("Always ask"), description: t("Review each change before it is applied.") },
    { key: "smart", value: "smart", label: t("Smart approval"), description: t("AI applies routine edits automatically. You review deletions, overwrites, and sensitive changes.") },
    { key: "auto", value: true, label: t("Auto-execute"), description: t("Apply changes without asking, including deletions.") },
  ] as const;
  const current = options.find(item => item.value === mode) ?? options[0];
  function choose(key: string) {
    menu.current?.hidePopover();
    const choice = options.find(item => item.key === key);
    if (!choice || choice.value === mode) return;
    if (choice.value === true) setConfirm(true);
    else onChange(choice.value);
  }
  const nativePicker = phone || typeof HTMLElement === "undefined" || !("showPopover" in HTMLElement.prototype);
  const className = `note-ai-auto page-approval${mode ? " is-active" : ""}`;
  const label = <>
    <span className="note-ai-auto-label">{current.label}</span>
    <ChevronDown size={14} aria-hidden="true" />
  </>;

  return <>
    {nativePicker ? <span className={className}>
      {label}
      <select ref={select} aria-label={t("AI approval")} value={current.key} onChange={event => choose(event.currentTarget.value)}>
        {options.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
    </span> : <>
      <button type="button" ref={trigger} className={className} popoverTarget={id} aria-haspopup="menu"
        aria-label={`${t("AI approval")} · ${current.label}`}>{label}</button>
      <div id={id} ref={menu} popover="auto" className="page-approval-menu" role="menu" aria-label={t("AI approval")}
        onToggle={event => {
          const list = event.currentTarget;
          const button = trigger.current;
          if (!button || !list.matches(":popover-open")) return;
          const place = () => {
            const rect = button.getBoundingClientRect();
            list.style.left = Math.max(8, Math.min(rect.left + (rect.width - list.offsetWidth) / 2, window.innerWidth - list.offsetWidth - 8)) + "px";
            list.style.top = Math.max(8, rect.top - list.offsetHeight - 6) + "px";
          };
          place();
          list.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
        }}
        onKeyDown={event => {
          const list = event.currentTarget;
          const items = Array.from(list.querySelectorAll("button"));
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          if (event.key === "Tab") { list.hidePopover(); focus(); return; }
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
            : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }}>
        {options.map(option => <button type="button" role="menuitemradio" aria-checked={option.value === mode}
          tabIndex={-1} key={option.key} onClick={() => choose(option.key)}>
          <span>{option.label}</span>
          {option.value === mode && <Check size={17} aria-hidden="true" />}
          <small>{option.description}</small>
        </button>)}
      </div>
    </>}
    {confirm && <LazyConfirmDialog
      title={t("Enable auto-execute?")}
      body={t("AI can delete or overwrite content on this page and create new pages without asking. This setting applies to all pages of this type on this device.")}
      confirmLabel={t("Auto-execute")} error="" onLazyDismiss={close} onClose={close}
      onConfirm={async () => { onChange(true); return true; }}
    />}
  </>;
}
