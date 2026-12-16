import { mergeTranscribedText } from "@/lib/voice-text";
import { identityFetch } from "@/lib/web-identity";

function joinSpeech(left: string, right: string) {
  if (!left || !right || /\s$/.test(left) || /^\s/.test(right)) return left + right;
  return mergeTranscribedText(left, right).text + (right.match(/\s+$/)?.[0] ?? "");
}

type Result = { text: string; interrupted: boolean } | null;

// Load alongside the permission prompt so PCM capture starts with MediaRecorder.
export async function prepareVoicePCM(signal: AbortSignal) {
  if (typeof AudioWorkletNode === "undefined" || typeof WebSocket === "undefined") return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let context: AudioContext | undefined;
  try {
    context = new AudioContext();
    const audio = context;
    signal.addEventListener("abort", () => void audio.close().catch(() => {}), { once: true });
    await Promise.race([
      Promise.all([audio.resume(), audio.audioWorklet.addModule("/voice-pcm.js")]),
      new Promise((_, reject) => { timeout = setTimeout(reject, 1500); }),
    ]);
    if (!signal.aborted && audio.state === "running" && audio.sampleRate >= 16000) return audio;
  } catch { /* MediaRecorder still works without an audio worklet. */ }
  finally { clearTimeout(timeout); }
  void context?.close().catch(() => {});
}

export function startLiveVoice(context: AudioContext, stream: MediaStream, signal: AbortSignal,
  preview: (text: string, interrupted: boolean) => void, denied: (error?: string) => void) {
  let resolve!: (result: Result) => void;
  const result = new Promise<Result>(done => { resolve = done; });
  const request = new AbortController();
  const queue: ArrayBuffer[] = [];
  let socket: WebSocket | undefined;
  let node: AudioWorkletNode | undefined;
  let settled = false;
  let requested = false;
  let ready = false;
  let flushed = false;
  let ending = false;
  let speaking = false;
  let final = "";
  let interim = "";
  let timer = setTimeout(interrupt, 12_000);
  let flushTimeout: ReturnType<typeof setTimeout> | undefined;
  const endRetries: ReturnType<typeof setTimeout>[] = [];
  let quiet: ReturnType<typeof setTimeout> | undefined;

  function settle(value: Result) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    endRetries.forEach(clearTimeout);
    clearTimeout(quiet);
    clearTimeout(flushTimeout);
    request.abort();
    queue.length = 0;
    node?.disconnect();
    void context.close().catch(() => {});
    socket?.close();
    resolve(value);
  }

  function interrupt() {
    if (settled) return;
    // A dropped response may have consumed quota. Only retry a known
    // unavailable response or a local failure before asking for a token.
    if (!requested) return settle(null);
    const text = joinSpeech(final, interim);
    settle({ text, interrupted: true });
    if (!signal.aborted) preview(text, true);
  }

  function send(data: object) {
    try {
      if (!socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 1_000_000) return interrupt();
      socket.send(JSON.stringify(data));
    } catch { interrupt(); }
  }

  // Google emits no further event for silence after a finalized segment.
  // Wait for in-flight speech starts, but never overwrite an unfinished phrase.
  function finishAfterQuiet(delay: number) {
    clearTimeout(quiet);
    if (!speaking && !interim) {
      if (socket?.bufferedAmount) {
        quiet = setTimeout(() => finishAfterQuiet(1500), 50);
        return;
      }
      // Leave a response window after the last end retry at 3.2 seconds.
      quiet = setTimeout(() => {
        if (socket?.bufferedAmount) return finishAfterQuiet(1500);
        settle({ text: final, interrupted: false });
      }, final ? delay : 4700);
    }
  }

  function drain() {
    if (!ready || settled) return;
    for (const buffer of queue.splice(0)) {
      if (settled) return;
      const data = btoa(String.fromCharCode(...new Uint8Array(buffer)));
      send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data } } });
    }
    if (flushed && !ending && !settled) {
      ending = true;
      timer = setTimeout(() => {
        if (speaking || interim || socket?.bufferedAmount) return interrupt();
        settle({ text: final, interrupted: false });
      }, 6000);
      const end = { realtimeInput: { audioStreamEnd: true } };
      send(end);
      if (settled) return;
      finishAfterQuiet(1500);
      // Google can miss the end marker while processing a burst of buffered
      // audio. Repeat only the marker, never the audio or the token request.
      for (const ms of [700, 1800, 3200]) {
        endRetries.push(setTimeout(() => {
          if (!settled && (speaking || interim || !final)) send(end);
        }, ms));
      }
    }
  }

  async function connect() {
    try {
      requested = true;
      const response = await identityFetch("/api/transcribe/live", {
        method: "POST", redirect: "error", signal: request.signal,
      });
      if (settled) return;
      if (!response.ok) {
        // Switching to batch cannot cure a consent or quota denial.
        const detail = await response.json().catch(() => null);
        if (response.status === 503 && detail?.code === "voice_batch") return settle(null);
        if (!settled) denied(typeof detail?.error === "string" ? detail.error : undefined);
        return;
      }
      const { url, setup } = await response.json();
      if (settled) return;
      const endpoint = new URL(url);
      if (endpoint.origin !== "wss://generativelanguage.googleapis.com" || !setup) return interrupt();
      socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => send({ setup });
      socket.onerror = socket.onclose = interrupt;
      socket.onmessage = ({ data }) => {
        if (settled) return;
        try {
          const message = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data));
          if (message.error) return interrupt();
          if (message.setupComplete && !ready) {
            clearTimeout(timer);
            ready = true;
            drain();
          }
          if (message.voiceActivity?.type === "ACTIVITY_START") {
            speaking = true;
            clearTimeout(quiet);
          }
          if (message.voiceActivity?.type === "ACTIVITY_END" && speaking) {
            speaking = false;
            if (ending) finishAfterQuiet(1500);
          }
          const content = message.serverContent;
          if (!content) return;
          const part = content.inputTranscription?.text;
          const draft = content.interimInputTranscription?.text;
          if (typeof part === "string") {
            speaking = false;
            final = joinSpeech(final, part);
            interim = "";
          }
          if (typeof draft === "string") interim = draft;
          preview(joinSpeech(final, interim), false);
          // The trailing ACTIVITY_END may carry empty serverContent. It must
          // not cancel the finalization timer set by generationComplete.
          if (ending && (typeof draft === "string" || typeof part === "string")) {
            // Completion metadata may precede the actual text.
            finishAfterQuiet(1200);
          }
        } catch { interrupt(); }
      };
    } catch { interrupt(); }
  }

  signal.addEventListener("abort", () => settle(null), { once: true });
  try {
    node = new AudioWorkletNode(context, "voice-pcm", { channelCount: 1, channelCountMode: "explicit" });
    node.onprocessorerror = interrupt;
    node.port.onmessage = ({ data }) => {
      if (settled || flushed) return;
      if (data === null) {
        clearTimeout(flushTimeout);
        flushed = true;
      } else queue.push(data);
      drain();
    };
    context.createMediaStreamSource(stream).connect(node);
    node.connect(context.destination);
    void connect();
  } catch { interrupt(); }

  return () => {
    if (!settled) {
      // Bound the wait even if the audio thread has been suspended.
      flushTimeout = setTimeout(interrupt, 1500);
      node?.port.postMessage("flush");
    }
    return result;
  };
}
