"use client";

import { Check, LoaderCircle, Mic, X } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useT } from "@/components/i18n-provider";
import { useVoiceInput } from "@/lib/use-voice-input";
import { formatVoiceDuration, mergeTranscribedText } from "@/lib/voice-text";

export function VoiceMicButton({ disabled, onStart }: { disabled: boolean; onStart: () => void }) {
  const t = useT();
  return (
    <button type="button" className="voice-button voice-mic" disabled={disabled}
      aria-label={t("Voice input")} title={t("Voice input")} onClick={onStart}>
      <Mic size={19} aria-hidden="true" />
    </button>
  );
}

export function VoiceRecordingBar({ voice }: { voice: ReturnType<typeof useVoiceInput> }) {
  const t = useT();
  const preview = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (preview.current) preview.current.scrollTop = preview.current.scrollHeight;
  }, [voice.preview]);
  const waiting = voice.status === "transcribing";
  const label = waiting ? t("Transcribing…") : t("Finish recording");
  return (
    <div className="voice-bar" role="group" aria-label={t("Voice input")}>
      {voice.preview && <div ref={preview} className="voice-preview" dir="auto">{voice.preview}</div>}
      {voice.error && <div className="voice-feedback" role="alert">{t(voice.error)}</div>}
      <button type="button" className="voice-button" onClick={voice.cancel}
        title={t("Cancel")} aria-label={t("Cancel")}>
        <X size={19} aria-hidden="true" />
      </button>
      <div className="voice-wave" aria-hidden="true">
        {voice.levels.map((level, i) => <span key={i} style={{ height: Math.max(10, level * 100) + "%" }} />)}
      </div>
      <span className="voice-timer" dir="ltr">{formatVoiceDuration(voice.elapsedSeconds)}</span>
      <button type="button" className="voice-button voice-confirm" onClick={voice.confirm}
        disabled={waiting || voice.pending} aria-label={label} title={label}>
        {waiting ? <LoaderCircle className="voice-spinner" size={19} /> : <Check size={19} strokeWidth={2.5} />}
      </button>
      {waiting && <span role="status" className="sr-only">{label}</span>}
    </div>
  );
}

// Only this component updates at waveform speed. Key it by the destination of the draft
// so switching chats releases the microphone and invalidates late permission/results.
export function VoiceComposerActions({ inputRef, onText, onActiveChange, phone, disabled, hidden, children }: {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onText: (text: string, input: HTMLTextAreaElement) => void;
  onActiveChange: (active: boolean) => void;
  phone: boolean;
  disabled: boolean;
  hidden: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const selection = useRef<{ value: string; start: number; end: number } | null>(null);
  const voice = useVoiceInput((spoken) => {
    const input = inputRef.current;
    if (!input) return;
    const before = selection.current;
    const { text, cursor } = mergeTranscribedText(input.value, spoken, before?.value === input.value ? before : null);
    flushSync(() => onText(text, input));
    // The user may already be typing in the page editor by the time the response arrives.
    const focused = document.activeElement;
    if (!focused || focused === document.body || focused === input || focused.closest(".voice-bar")) {
      input.focus({ preventScroll: true });
    }
    input.setSelectionRange(cursor, cursor);
  }, phone);

  const { cancel } = voice;
  useLayoutEffect(() => {
    if (!voice.active) return;
    onActiveChange(true);
    // Never record behind another modal, or move focus back from its input on a late result.
    function onFocus(event: FocusEvent) {
      const modal = event.target instanceof Element && event.target.closest('dialog[open], [aria-modal="true"]');
      if (modal && !modal.contains(inputRef.current)) cancel();
    }
    document.addEventListener("focusin", onFocus);
    return () => {
      document.removeEventListener("focusin", onFocus);
      onActiveChange(false);
    };
  }, [voice.active, cancel, inputRef, onActiveChange]);

  const feedback = voice.error ?? voice.notice;
  useLayoutEffect(() => {
    if (!feedback) return;
    const input = inputRef.current;
    input?.addEventListener("input", cancel);
    return () => input?.removeEventListener("input", cancel);
  }, [feedback, inputRef, cancel]);

  if (voice.active) return <VoiceRecordingBar voice={voice} />;
  return (
    <>
      <div className="composer-actions">
        {voice.supported && !hidden && <VoiceMicButton disabled={disabled} onStart={() => {
          const input = inputRef.current;
          if (!input) return;
          selection.current = { value: input.value, start: input.selectionStart, end: input.selectionEnd };
          void voice.start();
        }} />}
        {children}
      </div>
      {feedback && <div className="voice-feedback" role={voice.error ? "alert" : "status"}>{t(feedback)}</div>}
    </>
  );
}
