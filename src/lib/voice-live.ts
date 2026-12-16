import { identityFetch } from "@/lib/web-identity";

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
  let issued = false;
  let ready = false;
  let flushed = false;
  let ending = false;
  let final = "";
  let interim = "";
  let timer = setTimeout(interrupt, 12_000);
  let flushTimeout: ReturnType<typeof setTimeout> | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;

  function settle(value: Result) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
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
    // A successful token response has already spent this recording's quota.
    if (!issued) return settle(null);
    const text = final + interim;
    settle({ text, interrupted: true });
    if (!signal.aborted) preview(text, true);
  }

  function send(data: object) {
    try {
      if (!socket || socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 1_000_000) return interrupt();
      socket.send(JSON.stringify(data));
    } catch { interrupt(); }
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
      timer = setTimeout(interrupt, 6000);
      send({ realtimeInput: { audioStreamEnd: true } });
    }
  }

  async function connect() {
    try {
      const response = await identityFetch("/api/transcribe/live", {
        method: "POST", redirect: "error", signal: request.signal,
      });
      if (settled) return;
      if ([401, 403, 429].includes(response.status)) {
        // Switching to batch cannot cure a consent or quota denial.
        const detail = await response.json().catch(() => null);
        if (!settled) denied(typeof detail?.error === "string" ? detail.error : undefined);
        return;
      }
      if (!response.ok) return settle(null);
      issued = true;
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
          const content = message.serverContent;
          if (!content) return;
          const part = content.inputTranscription?.text;
          const draft = content.interimInputTranscription?.text;
          if (typeof part === "string") {
            final += part;
            interim = "";
          }
          if (typeof draft === "string") interim = draft;
          preview(final + interim, false);
          // Automatic VAD may complete several turns in one recording. Only
          // settle after stream end and allow adjacent final chunks to arrive.
          if (ending) {
            clearTimeout(quiet);
            if (!interim && (part || content.turnComplete || content.generationComplete)) {
              quiet = setTimeout(() => settle({ text: final, interrupted: false }),
                content.turnComplete || content.generationComplete ? 300 : 1200);
            }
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
      node?.port.postMessage("flush");
      // Bound the wait even if the audio thread has been suspended.
      flushTimeout = setTimeout(interrupt, 1500);
    }
    return result;
  };
}
