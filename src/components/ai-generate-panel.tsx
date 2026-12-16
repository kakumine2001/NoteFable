"use client";

import { ArrowUp, Check, ChevronDown, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { AnswerMenu } from "@/components/answer-actions";
import { AppIcon } from "@/components/app-icon";
import { useT } from "@/components/i18n-provider";
import { PageKindIcon } from "@/components/page-kind-icon";
import { isImeKeyEvent } from "@/lib/ime";
import { aiEntryKindLocked, resolveAiEntryKind } from "@/lib/workspace-sections";
import { AI_GENERATE_KINDS, MAX_AI_PROMPT_CHARS, type AiGenerateKind } from "@/lib/ai-generate";
import {
  closeAiGenerate,
  getAiGenerate,
  isAiGenerateBusy,
  setAiGenerateLoadingUi,
  subscribeAiGenerate,
} from "@/lib/ai-generate-jobs";
import { AI_CREATION_INTENT_HANDLERS, LazyAiGenerateDialog } from "@/lib/lazy-dialogs";
import { msg } from "@/lib/i18n/translate";
import { nativeCanShowAiGenerate, postToNative } from "@/lib/native-bridge";
import { PAGE_KIND_LABELS, type PageKind } from "@/lib/page-kinds";
import type { SlidesFlush } from "@/lib/slides-wizard-jobs";

// ワークスペースの統合「AI で生成」スタジオの常駐殻（ホーム入力バー WorkspaceAiEntry と常駐ホスト AiGenerateHost）。
// 順序は常に新しい順（ノート → ホワイトボード → スライド）。ダイアログ本体は ai-generate-dialog.tsx として遅延読み込みする。

function orderedCreatableKinds(kinds?: readonly PageKind[]): AiGenerateKind[] {
  if (!kinds?.length) return [...AI_GENERATE_KINDS];
  const allowed = new Set<PageKind>(kinds);
  const ordered = AI_GENERATE_KINDS.filter((kind) => allowed.has(kind));
  return ordered.length ? ordered : ["note"];
}

const ENTRY_PLACEHOLDERS: Record<AiGenerateKind, string> = {
  note: msg("Create a note with AI…"),
  whiteboard: msg("Create a whiteboard with AI…"),
  slides: msg("Create slides with AI…"),
};

const ENTRY_TEXTAREA_MAX_PX = 96; // 4 lines × 24px

function resizeEntryTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "auto";
  const next = Math.min(el.scrollHeight, ENTRY_TEXTAREA_MAX_PX);
  el.style.height = `${Math.max(24, next)}px`;
  el.style.overflowY = el.scrollHeight > ENTRY_TEXTAREA_MAX_PX ? "auto" : "hidden";
}

// ---- ワークスペースホーム / 空状態の統合エントリー ----

export function WorkspaceAiEntry({
  kinds,
  activeFilter,
  busy,
  onOpen,
}: {
  kinds: readonly PageKind[];
  activeFilter?: PageKind | null;
  busy?: boolean;
  onOpen: (opts: { kind: AiGenerateKind; prompt?: string; autoStart?: boolean }) => void;
}) {
  const t = useT();
  const kindMenuId = useId();
  const available = orderedCreatableKinds(kinds);
  const [rememberedKind, setRememberedKind] = useState<AiGenerateKind>(() => available[0]);
  const [prompt, setPrompt] = useState("");
  const openingText = useRef<string | null>(null);
  const [kindMenu, setKindMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [compactOptions, setCompactOptions] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const kindRef = useRef<HTMLElement>(null);
  const optionsRef = useRef<HTMLButtonElement>(null);
  const optionsLabelRef = useRef<HTMLSpanElement>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  const optionsExpandedWidthRef = useRef(0);

  const effectiveKind = resolveAiEntryKind(available, activeFilter, rememberedKind);
  const kindLocked = aiEntryKindLocked(available, activeFilter);
  const activeKindMenu = kindLocked ? null : kindMenu;
  const hasPrompt = prompt.trim().length > 0;
  const optionsText = t("Options");
  const closeKindMenu = useCallback(() => setKindMenu(null), []);

  useEffect(() => subscribeAiGenerate(() => {
    const original = openingText.current;
    if (original === null) return;
    const panel = getAiGenerate();
    if (panel?.phase === "loading" || panel?.phase === "failed") return;
    openingText.current = null;
    if (panel) setPrompt(live => live === original ? "" : live);
  }), []);

  useEffect(() => {
    resizeEntryTextarea(textareaRef.current);
  }, [prompt]);

  // 狭い画面で「オプション」の文字まで入らないときだけアイコンのみに折りたたむ。
  useEffect(() => {
    optionsExpandedWidthRef.current = 0;
  }, [optionsText]);

  useEffect(() => {
    const footer = footerRef.current;
    if (!footer) return;
    const measure = () => {
      const kindEl = kindRef.current;
      const optionsEl = optionsRef.current;
      const sendEl = sendRef.current;
      if (!kindEl || !optionsEl || !sendEl) return;
      if (optionsLabelRef.current && optionsEl.offsetWidth > 0) {
        optionsExpandedWidthRef.current = optionsEl.offsetWidth;
      }
      const fullOptionsWidth = optionsExpandedWidthRef.current || optionsEl.offsetWidth;
      const needed = kindEl.offsetWidth + fullOptionsWidth + sendEl.offsetWidth + 16;
      const availableWidth = footer.clientWidth;
      if (availableWidth <= 0) return;
      setCompactOptions((current) => (current ? needed + 8 > availableWidth : needed > availableWidth));
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(footer);
    if (kindRef.current) observer?.observe(kindRef.current);
    return () => { observer?.disconnect(); };
  }, [effectiveKind, kindLocked, optionsText]);

  function launch(autoStart: boolean) {
    if (busy) return;
    const text = prompt.trim();
    openingText.current = text ? prompt : null;
    if (autoStart && text) {
      onOpen({ kind: effectiveKind, prompt: text, autoStart: true });
      return;
    }
    onOpen({ kind: effectiveKind, prompt: text || undefined, autoStart: false });
  }

  return (
    <section className="ws-ai-studio" aria-label={t("Generate with AI")}>
      <div className="ws-ai-studio-input-row">
        <span className="ws-ai-studio-mascot" aria-hidden="true">
          <AppIcon size={24} animated state={hasPrompt ? "typing" : "idle"} />
        </span>
        <textarea
          ref={textareaRef}
          className="ws-ai-studio-textarea"
          dir="auto"
          rows={1}
          maxLength={MAX_AI_PROMPT_CHARS}
          disabled={busy}
          value={prompt}
          aria-label={t("Generate with AI")}
          placeholder={t(ENTRY_PLACEHOLDERS[effectiveKind])}
          {...AI_CREATION_INTENT_HANDLERS}
          onChange={(event) => {
            setPrompt(event.target.value);
            resizeEntryTextarea(event.currentTarget);
          }}
          onKeyDown={(event) => {
            // チャット入力欄と同一ルール：IME 確定は無視、タッチ端末の Enter は改行（Ctrl/Cmd+Enter のみ送信）。
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              (event.ctrlKey || event.metaKey || !window.matchMedia("(hover: none) and (pointer: coarse)").matches) &&
              !isImeKeyEvent(event.nativeEvent)
            ) {
              event.preventDefault();
              if (hasPrompt) launch(true);
            }
          }}
        />
      </div>
      <div ref={footerRef} className="ws-ai-studio-footer">
        {kindLocked ? (
          <span
            ref={(el) => { kindRef.current = el; }}
            className={`ws-ai-kind-plain is-${effectiveKind}`}
          >
            <PageKindIcon kind={effectiveKind} size={14} aria-hidden="true" />
            <span>{t(PAGE_KIND_LABELS[effectiveKind])}</span>
          </span>
        ) : (
          <button
            ref={(el) => { kindRef.current = el; }}
            type="button"
            className={`ws-ai-kind-chip is-${effectiveKind}`}
            disabled={busy}
            aria-haspopup="menu"
            aria-expanded={Boolean(activeKindMenu)}
            aria-controls={activeKindMenu ? kindMenuId : undefined}
            aria-label={`${t("Page type")}: ${t(PAGE_KIND_LABELS[effectiveKind])}`}
            {...AI_CREATION_INTENT_HANDLERS}
            onClick={(event) => setKindMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: false })}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              setKindMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: event.key === "ArrowUp" });
            }}
          >
            <PageKindIcon kind={effectiveKind} size={14} aria-hidden="true" />
            <span>{t(PAGE_KIND_LABELS[effectiveKind])}</span>
            <ChevronDown size={13} className="ws-ai-kind-chevron" aria-hidden="true" />
          </button>
        )}
        <button
          ref={optionsRef}
          type="button"
          className={`ws-ai-options-btn${compactOptions ? " is-icon-only" : ""}`}
          disabled={busy}
          aria-haspopup="dialog"
          aria-label={optionsText}
          title={optionsText}
          {...AI_CREATION_INTENT_HANDLERS}
          onClick={() => launch(false)}
        >
          <SlidersHorizontal size={14} aria-hidden="true" />
          {!compactOptions && <span ref={optionsLabelRef}>{optionsText}</span>}
        </button>
        <button
          ref={sendRef}
          type="button"
          className="ws-ai-send-btn"
          disabled={busy || !hasPrompt}
          aria-haspopup="dialog"
          aria-label={t("Generate with AI")}
          title={t("Generate with AI")}
          {...AI_CREATION_INTENT_HANDLERS}
          onClick={() => launch(true)}
        >
          <ArrowUp size={20} strokeWidth={2.1} aria-hidden="true" />
        </button>
      </div>
      {activeKindMenu && (
        <AnswerMenu
          id={kindMenuId}
          label={t("Page type")}
          className="ws-home-menu ws-ai-kind-menu"
          anchor={activeKindMenu.anchor}
          trigger={activeKindMenu.trigger}
          focusLast={activeKindMenu.focusLast}
          onClose={closeKindMenu}
        >
          {available.map((kind) => {
            const selected = effectiveKind === kind;
            return (
              <button
                key={kind}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className="chat-menu-item ws-menu-item"
                onClick={() => {
                  setRememberedKind(kind);
                  closeKindMenu();
                }}
              >
                <PageKindIcon kind={kind} size={16} aria-hidden="true" />
                <span className="ws-menu-item-label">{t(PAGE_KIND_LABELS[kind])}</span>
                {selected && <Check size={15} className="ws-menu-check" aria-hidden="true" />}
              </button>
            );
          })}
        </AnswerMenu>
      )}
    </section>
  );
}

// ---- 統合パネル Host（画面に 1 つだけ置く） ----

const dismissAiGenerate = () => {
  closeAiGenerate();
};

export function AiGenerateHost({
  embedded = false,
  flush,
  kinds,
}: {
  embedded?: boolean;
  flush?: SlidesFlush;
  kinds?: readonly PageKind[];
}) {
  const view = useSyncExternalStore(subscribeAiGenerate, getAiGenerate, () => null);
  const busy = useSyncExternalStore(subscribeAiGenerate, isAiGenerateBusy, () => false);
  const visible = view !== null;
  const reportedClosedBusy = useRef(false);

  useEffect(() => {
    if (!embedded || !visible || !nativeCanShowAiGenerate()) return;
    reportedClosedBusy.current = false;
    postToNative({ type: "aiGenerate", state: "open" });
    return () => {
      const stillBusy = isAiGenerateBusy();
      reportedClosedBusy.current = stillBusy;
      postToNative({ type: "aiGenerate", state: "closed", busy: stillBusy });
    };
  }, [embedded, visible]);

  useEffect(() => {
    if (!embedded || visible || busy || !reportedClosedBusy.current || !nativeCanShowAiGenerate()) return;
    reportedClosedBusy.current = false;
    postToNative({ type: "aiGenerate", state: "closed", busy: false });
  }, [embedded, visible, busy]);

  if (!view) return null;
  return (
    <LazyAiGenerateDialog
      key={view.key}
      view={view}
      embedded={embedded}
      flush={flush}
      kinds={orderedCreatableKinds(kinds)}
      onLazyDismiss={dismissAiGenerate}
      onLazyPendingChange={setAiGenerateLoadingUi}
    />
  );
}
