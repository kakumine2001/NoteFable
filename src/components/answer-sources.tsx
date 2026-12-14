"use client";

import { ArrowUpRight, ChevronRight, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/components/i18n-provider";
import { type AnswerSourceLink, sourceIcon } from "@/lib/answer-sources";
import { PHONE_MEDIA_QUERY } from "@/lib/breakpoints";
import { watchMenuDismiss } from "@/lib/menu-dismiss";
import { useBackToClose } from "@/lib/use-back-to-close";
import { useDialogFocusReturn } from "@/lib/use-dialog-focus-return";
import { useSwipeDismiss } from "@/lib/use-swipe-dismiss";
import "./answer-sources.css";

type Props = { sources: AnswerSourceLink[] };

function SiteIcon({ host }: { host: string }) {
  const src = sourceIcon(host);
  return (
    <span className="source-site" aria-hidden="true">
      {host.charAt(0).toUpperCase()}
      {/* eslint-disable-next-line @next/next/no-img-element -- Remote site icon with a local fallback. */}
      {src && <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer"
        onError={event => { event.currentTarget.hidden = true; }} />}
    </span>
  );
}

function SourcesList({ sources }: Props) {
  return (
    <ul>{sources.map(({ href, title, host }) => (
      <li key={href}>
        <a href={href} target="_blank" rel="noopener noreferrer">
          <SiteIcon host={host} />
          <span className="source-label">
            <bdi>{title}</bdi>
            {title.replace(/^www\./i, "").toLowerCase() !== host && <small><bdi dir="ltr">{host}</bdi></small>}
          </span>
          <ArrowUpRight size={16} aria-hidden="true" />
        </a>
      </li>
    ))}</ul>
  );
}

function SourcesDialog({ sources, close }: Props & { close: () => void }) {
  const t = useT();
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const handle = useRef<HTMLDivElement>(null);
  const { attach, bind } = useSwipeDismiss<HTMLDivElement>({ axis: "y", direction: 1, onDismiss: close });
  useBackToClose(true, close);
  useDialogFocusReturn(ref);
  useEffect(() => {
    ref.current?.showModal();
    // Chromium otherwise treats a fast downward drag as a fling and swallows the next tap.
    const grip = handle.current;
    const preventFling = (event: TouchEvent) => { if (event.cancelable) event.preventDefault(); };
    grip?.addEventListener("touchstart", preventFling, { passive: false });
    return () => grip?.removeEventListener("touchstart", preventFling);
  }, []);

  return createPortal(
    <dialog className="sources-dialog" aria-labelledby={id} ref={ref}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="sources-panel" ref={attach}>
        <div className="sources-handle" ref={handle} {...bind} aria-hidden="true" />
        <header>
          <h2 id={id}>{t("Sources")} <span>{sources.length}</span></h2>
          <button type="button" aria-label={t("Close")} onClick={close}><X size={18} /></button>
        </header>
        <SourcesList sources={sources} />
      </div>
    </dialog>, document.body,
  );
}

// The desktop list stays next to the trigger in tab order. The top layer keeps it
// clear of scrolling chat containers without trapping focus or dimming the page.
function SourcesPopover({ sources, trigger, close }: Props & {
  trigger: RefObject<HTMLButtonElement | null>;
  close: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const t = useT();
  useLayoutEffect(() => {
    const button = trigger.current;
    const list = ref.current;
    if (!button || !list) return;
    list.showPopover?.();
    const position = () => {
      const rect = button.getBoundingClientRect();
      const above = rect.top;
      const below = window.innerHeight - rect.bottom;
      const rtl = getComputedStyle(button).direction === "rtl";
      const x = rtl ? rect.left : rect.right - list.offsetWidth;
      list.style.left = Math.max(8, Math.min(x, window.innerWidth - list.offsetWidth - 8)) + "px";
      list.style.maxHeight = Math.max(0, Math.max(above, below) - 16) + "px";
      list.style.top = (below >= above ? rect.bottom + 4 : rect.top - list.offsetHeight - 4) + "px";
    };
    position();
    const inside = (target: EventTarget | null) => target instanceof Node && (list.contains(target) || button.contains(target));
    const outside = (event: Event) => { if (!inside(event.target)) close(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      if (list.contains(document.activeElement)) button.focus({ preventScroll: true });
      close();
    };
    const stop = watchMenuDismiss({ isInside: inside, onClose: close, reposition: position, settleMs: 0 });
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      stop();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [trigger, close]);

  return (
    <div className="sources-popover sources-panel" popover="manual" ref={ref} role="region" aria-label={t("Sources")}>
      <SourcesList sources={sources} />
    </div>
  );
}

export function AnswerSources({ sources }: Props) {
  const t = useT();
  const [open, setOpen] = useState<"sheet" | "popover" | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const close = useCallback(() => setOpen(null), []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const hosts = [...new Set(sources.map(source => source.host))].slice(0, 3);
  return (
    <div className="sources-anchor"
      onPointerEnter={event => {
        window.clearTimeout(timer.current);
        if (event.pointerType === "mouse" && !window.matchMedia(PHONE_MEDIA_QUERY).matches) setOpen("popover");
      }}
      onPointerLeave={event => {
        if (event.pointerType !== "mouse" || open !== "popover") return;
        const anchor = event.currentTarget;
        timer.current = window.setTimeout(() => {
          if (!anchor.querySelector(".sources-popover:focus-within")) close();
        }, 180);
      }}>
      <button type="button" className="answer-action answer-sources" ref={trigger}
        aria-expanded={!!open} onClick={() => setOpen(window.matchMedia(PHONE_MEDIA_QUERY).matches ? "sheet" : "popover")}>
        <span className="source-stack">{hosts.map(host => <SiteIcon key={host} host={host} />)}</span>
        {t("Sources")} {sources.length}
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      {open === "popover" && <SourcesPopover sources={sources} trigger={trigger} close={close} />}
      {open === "sheet" && <SourcesDialog sources={sources} close={close} />}
    </div>
  );
}
