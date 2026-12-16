"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { msg } from "@/lib/i18n/translate";
import { isImeKeyEvent } from "@/lib/ime";
import { ensureNativeAiConsent, inNativeApp, nativeCanUseVoiceInput } from "@/lib/native-bridge";
import { useBackToClose } from "@/lib/use-back-to-close";
import { identityFetch, subscribeIdentityChange } from "@/lib/web-identity";
import { prepareVoicePCM, startLiveVoice } from "@/lib/voice-live";
import { MAX_VOICE_AUDIO_BYTES, MAX_VOICE_DURATION_SEC } from "@/lib/voice-text";

const mimeTypes = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/ogg"];
const supportedOnClient = () => typeof navigator.mediaDevices?.getUserMedia === "function"
  && typeof MediaRecorder !== "undefined" && (!inNativeApp() || nativeCanUseVoiceInput());
const unsupportedOnServer = () => false;
const subscribe = () => () => {};
const emptyLevels = Array<number>(60).fill(0);
const failed = msg("Could not transcribe audio. Please try again.");
const tooLong = msg("Recording is too long. Please keep it under 5 minutes.");

function startRecorder(stream: MediaStream) {
  // Some mobile browsers advertise an encoder but reject its options. Keep the
  // bitrate hint when possible so a five-minute take fits the upload limit.
  const audioBitsPerSecond = 32_000;
  const options: MediaRecorderOptions[] = [{ audioBitsPerSecond }];
  try {
    const mimeType = mimeTypes.find(type => MediaRecorder.isTypeSupported?.(type));
    if (mimeType) options.unshift({ mimeType, audioBitsPerSecond });
  } catch { /* Let the browser choose its own encoder. */ }
  for (const config of options) {
    let recorder: MediaRecorder | undefined;
    try {
      recorder = new MediaRecorder(stream, config);
      recorder.start();
      return recorder;
    } catch (error) {
      // Some browsers defer format validation to start(). Never retry a live capture.
      if (recorder && (recorder.state !== "inactive" || (error as Error)?.name !== "NotSupportedError")) throw error;
    }
  }
  const recorder = new MediaRecorder(stream);
  recorder.start();
  return recorder;
}

function microphoneError(error: unknown) {
  switch ((error as { name?: string } | null)?.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      if (inNativeApp()) return msg("Allow NoteFable to use your microphone in Settings, then try again.");
      return msg("Microphone access was denied. Allow microphone access in your browser settings and try again.");
    case "NotFoundError":
      return msg("No microphone was found.");
    default:
      return msg("Could not start recording. Please try again.");
  }
}

// The meter is optional. A missing or suspended audio context must not block recording.
function meter(stream: MediaStream, sample: (level: number) => void) {
  let context: AudioContext | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  try {
    context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    void context.resume().catch(() => {});
    const data = new Uint8Array(analyser.fftSize);
    interval = setInterval(() => {
      analyser.getByteTimeDomainData(data);
      let energy = 0;
      for (const value of data) energy += (value - 128) ** 2;
      sample(Math.min(1, Math.sqrt(energy / data.length) / 24));
    }, 80);
  } catch { /* Keep the quiet baseline. */ }
  return () => {
    clearInterval(interval);
    void context?.close().catch(() => {});
  };
}

type Session = { controller: AbortController; finish?: () => void };
type State = {
  status: "idle" | "recording" | "transcribing";
  pending: boolean;
  elapsedSeconds: number;
  levels: number[];
  preview: string;
  error: string | null;
  notice: string | null;
};
const idle: State = { status: "idle", pending: false, elapsedSeconds: 0, levels: emptyLevels, preview: "", error: null, notice: null };

export function useVoiceInput(onTranscript: (text: string) => void, phone: boolean) {
  const supported = useSyncExternalStore(subscribe, supportedOnClient, unsupportedOnServer);
  const [state, setState] = useState(idle);
  const session = useRef<Session | null>(null);
  const deliver = useRef(onTranscript);
  useLayoutEffect(() => { deliver.current = onTranscript; });

  const dispose = useCallback(() => {
    session.current?.controller.abort();
    session.current = null;
  }, []);
  const cancel = useCallback(() => {
    dispose();
    setState(idle);
  }, [dispose]);
  useLayoutEffect(() => dispose, [dispose]);

  const active = state.status !== "idle" || state.pending;
  useBackToClose(active && phone, cancel);
  useEffect(() => {
    if (!active) return;
    const unsubscribe = subscribeIdentityChange(cancel);
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeKeyEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    if (!phone) document.addEventListener("keydown", escape, true);
    // A native editor can stay mounted when the app goes into the background.
    const onVisibility = () => { if (document.hidden && inNativeApp()) cancel(); };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", cancel);
    return () => {
      unsubscribe();
      document.removeEventListener("keydown", escape, true);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", cancel);
    };
  }, [active, cancel, phone]);

  async function start() {
    if (!supported || session.current) return;
    const current: Session = { controller: new AbortController() };
    session.current = current;
    const { signal } = current.controller;
    setState({ ...idle, pending: true });

    function done(error: string | null, notice: string | null = null) {
      if (signal.aborted) return;
      dispose();
      setState({ ...idle, error, notice });
    }

    async function transcribe(audio: Blob) {
      if (signal.aborted) return;
      // A few bytes of container signature alone cannot contain an audio packet.
      if (audio.size < 32) return done(msg("No audio was recorded."));
      if (audio.size > MAX_VOICE_AUDIO_BYTES) return done(tooLong);
      // Include waiting for identity and reading the response. Reset the composer
      // directly even if a stalled fetch never settles after cancellation.
      const timeout = setTimeout(() => done(failed), 70_000);
      signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
      try {
        const body = new FormData();
        body.append("audio", audio, "recording");
        const response = await identityFetch("/api/transcribe", { method: "POST", body, signal, redirect: "error" });
        const result = await response.json();
        if (signal.aborted) return;
        if (!response.ok) return done(typeof result.error === "string" ? result.error : failed);
        if (typeof result.text !== "string") return done(failed);
        if (!result.text.trim()) return done(null, msg("No speech detected."));
        deliver.current(result.text);
        done(null);
      } catch {
        done(failed);
      }
    }

    try {
      if (!(await ensureNativeAiConsent())) return done(null);
      if (signal.aborted) return;
      let ready = false;
      const preparing = prepareVoicePCM(signal).then(context => { ready = true; return context; });
      // Give the audio thread a short head start before opening the microphone.
      let headStart: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([preparing, new Promise(resolve => { headStart = setTimeout(resolve, 150); })]);
      clearTimeout(headStart);
      if (signal.aborted) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      let released = false;
      let flushTimeout: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        clearTimeout(flushTimeout);
        if (released) return;
        released = true;
        stream.getTracks().forEach((track) => track.stop());
      };
      // Permission can arrive after cancellation or even after another recording starts.
      if (signal.aborted) return release();
      signal.addEventListener("abort", release, { once: true });

      // Capture immediately. A late worklet cannot recover earlier speech, so
      // keep the full local recording as the only source for that take.
      const liveReady = ready;
      const recorder = startRecorder(stream);
      let finishLive: ReturnType<typeof startLiveVoice> | undefined;
      let liveResult: ReturnType<NonNullable<typeof finishLive>> | undefined;
      const chunks: Blob[] = [];
      let confirmed = false;
      recorder.ondataavailable = (event) => {
        if (!signal.aborted && event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => {
        release();
        done(microphoneError(null));
      };
      recorder.onstop = async () => {
        recorder.onstop = null;
        release();
        if (signal.aborted) return;
        // A disconnected microphone must never submit an unconfirmed recording.
        if (!confirmed) return done(microphoneError(null));
        const live = await liveResult;
        if (signal.aborted) return;
        if (!live) return transcribe(new Blob(chunks, { type: recorder.mimeType }));
        if (live.text.trim()) deliver.current(live.text);
        if (live.interrupted) return done(failed);
        done(null, live.text.trim() ? null : msg("No speech detected."));
      };
      const started = Date.now();
      const elapsed = () => Math.min(MAX_VOICE_DURATION_SEC, Math.floor((Date.now() - started) / 1000));
      setState({ ...idle, status: "recording" });
      const stopMeter = meter(stream, (level) => {
        setState((prev) => ({ ...prev, levels: [...prev.levels.slice(1), level] }));
      });
      const tick = setInterval(() => {
        const elapsedSeconds = elapsed();
        setState((prev) => ({ ...prev, elapsedSeconds }));
      }, 1000);
      const timeout = setTimeout(() => current.finish?.(), MAX_VOICE_DURATION_SEC * 1000);
      function stopCapture() {
        clearTimeout(timeout);
        clearInterval(tick);
        stopMeter();
        try {
          if (recorder.state !== "inactive") recorder.stop();
        } catch {
          done(microphoneError(null));
        }
      }
      signal.addEventListener("abort", stopCapture, { once: true });
      void preparing.then(context => {
        if (!context) return;
        if (signal.aborted || confirmed || !liveReady) {
          void context.close().catch(() => {});
          return;
        }
        finishLive = startLiveVoice(context, stream, signal, (preview, interrupted) => {
          if (signal.aborted) return;
          if (interrupted && !confirmed) {
            // Keep the partial available for explicit confirmation only.
            recorder.onstop = null;
            signal.removeEventListener("abort", stopCapture);
            stopCapture();
            release();
            if (!preview.trim()) return done(failed);
            current.finish = () => {
              if (signal.aborted) return;
              deliver.current(preview);
              done(failed);
            };
          }
          setState(prev => ({ ...prev, preview, error: interrupted ? failed : null }));
        }, error => done(error || failed));
      });
      current.finish = () => {
        if (confirmed || signal.aborted) return;
        if (recorder.state === "inactive") return done(microphoneError(null));
        confirmed = true;
        liveResult = finishLive?.();
        signal.removeEventListener("abort", stopCapture);
        // Keep tracks alive until onstop flushes the final audio chunk (Safari/WebKit),
        // but release them on cancellation or if that event never arrives.
        flushTimeout = setTimeout(() => done(failed), 5_000);
        setState((prev) => ({ ...prev, status: "transcribing", elapsedSeconds: elapsed() }));
        stopCapture();
      };
    } catch (error) {
      done(microphoneError(error));
    }
  }

  return { ...state, active, supported, start, confirm: () => session.current?.finish?.(), cancel };
}
