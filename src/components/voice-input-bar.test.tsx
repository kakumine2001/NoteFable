import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyOtherTabsIdentityChanged, resetWebIdentityForTests, IDENTITY_CHANGE_STORAGE_KEY } from "@/lib/web-identity";
import { MAX_VOICE_AUDIO_BYTES, MAX_VOICE_DURATION_SEC } from "@/lib/voice-text";
import { VoiceComposerActions } from "./voice-input-bar";

vi.mock("@/components/i18n-provider", () => ({ useT: () => (text: string) => text }));
const consent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/native-bridge", () => ({
  ensureNativeAiConsent: consent,
  inNativeApp: () => !!document.documentElement.dataset.native,
  nativeCanUseVoiceInput: () => document.documentElement.dataset.native === "true",
}));

const getUserMedia = vi.fn();
const upload = vi.fn();
const stop = vi.fn();
const close = vi.fn();
const options = vi.fn();
const focus = vi.fn();
const select = vi.fn();
let audio: Blob;
const recorders: Recorder[] = [];
class Recorder {
  static isTypeSupported = vi.fn();
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  onerror?: () => void;
  constructor(_stream: MediaStream, config: MediaRecorderOptions) {
    options(config);
    recorders.push(this);
  }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: audio });
    this.onstop?.();
  }
}

class Meter {
  createAnalyser() { return { getByteTimeDomainData: (data: Uint8Array) => data.fill(150) }; }
  createMediaStreamSource() { return { connect: vi.fn() }; }
  async resume() {}
  close = close;
}

function Composer({ id = "a", hidden = false, disabled = false } = {}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [value, setValue] = useState("a red tree");
  const [active, setActive] = useState(false);
  return <>
    <textarea readOnly={active} ref={inputRef} value={value} onChange={() => {}} />
    <VoiceComposerActions key={id} inputRef={inputRef} onText={setValue} onActiveChange={setActive}
      phone={false} hidden={hidden} disabled={disabled}><button>Send</button></VoiceComposerActions>
  </>;
}

describe("VoiceMicButton, VoiceRecordingBar and useVoiceInput", () => {
  let root: Root;
  let container: HTMLElement;
  const stream = { getTracks: () => [{ stop }] };
  const button = (selector: string) => container.querySelector<HTMLButtonElement>(selector)!;
  const input = () => container.querySelector("textarea")!;
  const click = async (selector: string) => act(async () => { button(selector).click(); });
  const start = () => click(".voice-mic");
  const confirm = () => click(".voice-confirm");
  const cancel = () => click(".voice-bar button");

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    recorders.length = 0;
    consent.mockResolvedValue(true);
    getUserMedia.mockResolvedValue(stream);
    Recorder.isTypeSupported.mockReturnValue(true);
    audio = new Blob(["OggS", new Uint8Array(64)]);
    close.mockResolvedValue(undefined);
    upload.mockResolvedValue(Response.json({ text: " green " }));
    const dom = parseHTML("<html><body><div></div></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("MediaRecorder", Recorder);
    vi.stubGlobal("AudioContext", Meter);
    vi.stubGlobal("fetch", upload);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.querySelector("div")!;
    root = createRoot(container);
    await act(async () => root.render(<Composer />));
    Object.assign(input(), { value: "a red tree", selectionStart: 2, selectionEnd: 5, focus, setSelectionRange: select });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resetWebIdentityForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mockLive() {
    const send = vi.fn();
    const disconnect = vi.fn();
    const socket = { readyState: 1, bufferedAmount: 0, send, close: disconnect,
      onopen: () => {}, onclose: () => {}, onmessage: vi.fn<(event: { data: string }) => void>() };
    const port = {
      onmessage: vi.fn<(event: { data: ArrayBuffer | null }) => void>(),
      postMessage() { this.onmessage({ data: null }); },
    };
    vi.stubGlobal("AudioContext", class extends Meter {
      state = "running";
      sampleRate = 48000;
      audioWorklet = { addModule: vi.fn() };
    });
    vi.stubGlobal("AudioWorkletNode", class {
      port = port;
      connect() {}
      disconnect() {}
    });
    vi.stubGlobal("WebSocket", class {
      static OPEN = 1;
      constructor() { return socket; }
    });
    const setup = { inputAudioTranscription: { mode: "VERBATIM" } };
    upload.mockResolvedValueOnce(Response.json({ url: "wss://generativelanguage.googleapis.com/ws?token=test", setup }));
    const receive = (message: object) => socket.onmessage({ data: JSON.stringify(message) });
    const content = (serverContent: object) => act(async () => receive({ serverContent }));
    return { socket, setup, port, send, disconnect, receive, content };
  }

  it("buffers PCM before setup, previews without writing and inserts only appended finals on confirmation", async () => {
    const { socket, setup, port, send, disconnect, receive, content } = mockLive();
    await start();
    expect(upload).toHaveBeenCalledWith("/api/transcribe/live", expect.objectContaining({ method: "POST" }));
    expect(upload.mock.calls[0][1].body).toBeUndefined();
    port.onmessage({ data: new Uint8Array([0, 1]).buffer });
    socket.onopen();
    expect(send.mock.calls).toEqual([[JSON.stringify({ setup })]]);
    receive({ setupComplete: {} });
    expect(JSON.parse(send.mock.calls[1][0])).toEqual({
      realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: "AAE=" } },
    });
    await content({ inputTranscription: { text: "dark" }, turnComplete: true });
    await content({ interimInputTranscription: { text: " blue" } });
    await content({ interimInputTranscription: { text: " grey" } });
    expect(button(".voice-preview").textContent).toBe("dark grey");
    expect(input().value).toBe("a red tree");
    await confirm();
    expect(JSON.parse(send.mock.calls.at(-1)![0])).toEqual({ realtimeInput: { audioStreamEnd: true } });
    await content({ inputTranscription: { text: " green" }, turnComplete: true });
    await act(async () => vi.advanceTimersByTimeAsync(1300));
    expect(input().value).toBe("a dark green tree");
    expect(disconnect).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
  });

  it.each([true, false])("handles Google activity events when pausing before confirm (%s)", async paused => {
    const { receive, content, disconnect } = mockLive();
    await start();
    receive({ setupComplete: {} });
    const segment = async (text: string) => {
      await act(async () => receive({ voiceActivity: { type: "ACTIVITY_START" }, serverContent: {} }));
      await content({ inputTranscription: { text } });
      await content({ generationComplete: true });
      await act(async () => receive({ voiceActivity: { type: "ACTIVITY_END" }, serverContent: {} }));
    };
    await segment("dark.");
    if (!paused) await confirm();
    await segment("Green");
    if (paused) await confirm();
    await act(async () => vi.advanceTimersByTimeAsync(1600));
    expect(input().value).toBe("a dark. Green tree");
    expect(button('[role="alert"]')).toBeNull();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("reasserts only the end marker if buffered speech is still provisional", async () => {
    const { receive, content, send, port } = mockLive();
    await start();
    port.onmessage({ data: new Uint8Array([0, 1]).buffer });
    await confirm();
    receive({ setupComplete: {} });
    await content({ interimInputTranscription: { text: "gre" } });
    await act(async () => vi.advanceTimersByTimeAsync(750));
    expect(send.mock.calls.map(([json]) => Object.keys(JSON.parse(json).realtimeInput))).toEqual([
      ["audio"], ["audioStreamEnd"], ["audioStreamEnd"],
    ]);
    await content({ inputTranscription: { text: "green" } });
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(send).toHaveBeenCalledTimes(3);
    expect(input().value).toBe("a green tree");
    expect(upload).toHaveBeenCalledOnce();
  });

  it("retains multiple finalized phrases after confirming during setup", async () => {
    const { receive, content } = mockLive();
    await start();
    await confirm();
    receive({ setupComplete: {} });
    await content({ inputTranscription: { text: "One." } });
    await act(async () => vi.advanceTimersByTimeAsync(720));
    await content({ inputTranscription: { text: " ¿Dos?" } });
    await act(async () => vi.advanceTimersByTimeAsync(1300));
    expect(input().value).toBe("a One. ¿Dos? tree");
  });

  it("waits for network drain and late text even after turn completion", async () => {
    const { socket, receive, content } = mockLive();
    await start();
    receive({ setupComplete: {} });
    socket.bufferedAmount = 4000;
    await confirm();
    await content({ turnComplete: true });
    await act(async () => vi.advanceTimersByTimeAsync(1420));
    socket.bufferedAmount = 0;
    await act(async () => vi.advanceTimersByTimeAsync(280));
    await content({ inputTranscription: { text: "green" } });
    await act(async () => vi.advanceTimersByTimeAsync(1300));
    expect(input().value).toBe("a green tree");
  });

  it("waits through all end retries for speech buffered before setup", async () => {
    const { receive, content, send, port } = mockLive();
    await start();
    port.onmessage({ data: new Uint8Array([0, 1]).buffer });
    await confirm();
    receive({ setupComplete: {} });
    await act(async () => vi.advanceTimersByTimeAsync(3450));
    expect(send.mock.calls.filter(([json]) => JSON.parse(json).realtimeInput?.audioStreamEnd)).toHaveLength(4);
    await content({ inputTranscription: { text: "green" } });
    await act(async () => vi.advanceTimersByTimeAsync(1300));
    expect(input().value).toBe("a green tree");
    expect(button('[role="alert"]')).toBeNull();
  });

  it.each([true, false])("classifies the six-second deadline by whether speech is final (%s)", async finalized => {
    const { receive, content } = mockLive();
    await start();
    receive({ setupComplete: {} });
    await content({ interimInputTranscription: { text: "green" } });
    await confirm();
    await act(async () => vi.advanceTimersByTimeAsync(5300));
    if (finalized) await content({ inputTranscription: { text: "blue" } });
    await act(async () => vi.advanceTimersByTimeAsync(800));
    expect(input().value).toBe(finalized ? "a blue tree" : "a green tree");
    expect(!!button('[role="alert"]')).toBe(!finalized);
  });

  it("treats speech detection without recognized words as silence", async () => {
    const { receive } = mockLive();
    await start();
    receive({ setupComplete: {} });
    receive({ voiceActivity: { type: "ACTIVITY_START" } });
    await confirm();
    receive({ voiceActivity: { type: "ACTIVITY_END" } });
    await act(async () => vi.advanceTimersByTimeAsync(4800));
    expect(button(".voice-feedback").textContent).toBe("No speech detected.");
  });

  it("cancels live previews and discards late final text", async () => {
    const { receive, content, disconnect } = mockLive();
    await start();
    receive({ setupComplete: {} });
    await content({ interimInputTranscription: { text: "green" } });
    await cancel();
    await content({ inputTranscription: { text: "green" } });
    expect(button(".voice-preview")).toBeNull();
    expect(input().value).toBe("a red tree");
    expect(disconnect).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
  });

  it("keeps interrupted partial text for confirmation without a second charge", async () => {
    const { socket, receive, content } = mockLive();
    await start();
    receive({ setupComplete: {} });
    await content({ interimInputTranscription: { text: "blue" } });
    await act(async () => socket.onclose());
    expect(stop).toHaveBeenCalledOnce();
    expect(input().value).toBe("a red tree");
    expect(button('[role="alert"]')).toBeTruthy();
    await confirm();
    expect(input().value).toBe("a blue tree");
    expect(upload).toHaveBeenCalledOnce();
  });

  it.each([403, 429, 502, 503, 504])("stops on a live denial (%i) without uploading audio", async status => {
    mockLive();
    upload.mockReset().mockResolvedValueOnce(Response.json({ error: "Denied" }, { status }));
    await start();
    expect(button('[role="alert"]').textContent).toBe("Denied");
    expect(input().value).toBe("a red tree");
    expect(stop).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
  });

  it("does not retry a lost token response as another billable request", async () => {
    mockLive();
    upload.mockReset().mockRejectedValueOnce(new TypeError("network"));
    await start();
    expect(button('[role="alert"]')).toBeTruthy();
    expect(input().value).toBe("a red tree");
    expect(stop).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
  });

  it("uses the original recording if live tokens are unavailable", async () => {
    mockLive();
    upload.mockReset().mockResolvedValueOnce(Response.json({ code: "voice_batch" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ text: "green" }));
    await start();
    await confirm();
    expect(upload.mock.calls.map(([url]) => url)).toEqual(["/api/transcribe/live", "/api/transcribe"]);
    expect(input().value).toBe("a green tree");
  });

  it("renders no microphone on the server, unsupported clients or while streaming", async () => {
    expect(renderToString(<Composer />)).not.toContain("voice-mic");
    expect(button(".voice-mic").getAttribute("aria-label")).toBe("Voice input");
    await act(async () => root.render(<Composer disabled />));
    expect(button(".voice-mic").disabled).toBe(true);
    await act(async () => root.render(<Composer hidden />));
    expect(button(".voice-mic")).toBeNull();
    vi.stubGlobal("MediaRecorder", undefined);
    await act(async () => root.render(<Composer />));
    expect(button(".voice-mic")).toBeNull();
  });

  it("meters live audio, submits a single file and restores selection and focus", async () => {
    await start();
    expect(options).toHaveBeenCalledWith({ audioBitsPerSecond: 32000, mimeType: "audio/webm;codecs=opus" });
    expect(button(".voice-confirm").getAttribute("aria-label")).toBe("Finish recording");
    await act(async () => vi.advanceTimersByTimeAsync(65000));
    expect(container.textContent).toContain("1:05");
    expect(button(".voice-wave span:last-child").style.height).not.toBe("10%");
    await confirm();
    expect(upload).toHaveBeenCalledOnce();
    const [url, init] = upload.mock.calls[0];
    expect(url).toBe("/api/transcribe");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(await init.body.get("audio").text()).toBe(await audio.text());
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(input().value).toBe("a green tree");
    expect(select).toHaveBeenCalledWith(7, 7);
    expect(focus).toHaveBeenCalledOnce();
  });

  it("falls back to the default encoder and automatically submits at five minutes", async () => {
    Recorder.isTypeSupported.mockReturnValue(false);
    await start();
    expect(options).toHaveBeenCalledWith({ audioBitsPerSecond: 32000 });
    await act(async () => vi.advanceTimersByTimeAsync(MAX_VOICE_DURATION_SEC * 1000 - 1));
    expect(upload).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(upload).toHaveBeenCalledOnce();
    expect(input().value).toBe("a green tree");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([1, 2])("can record when the browser rejects %i sets of recorder options", async (rejections) => {
    for (let i = 0; i < rejections; i++) options.mockImplementationOnce(() => { throw new TypeError("unsupported"); });
    await start();
    expect(options).toHaveBeenLastCalledWith(rejections === 1 ? { audioBitsPerSecond: 32000 } : undefined);
    await confirm();
    expect(input().value).toBe("a green tree");
    expect(upload).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([false, true])("only falls back after a startup rejection before capture starts (live=%s)", async (live) => {
    const startup = vi.spyOn(Recorder.prototype, "start").mockImplementationOnce(function (this: Recorder) {
      if (live) this.state = "recording";
      throw new DOMException("unsupported", "NotSupportedError");
    });
    try {
      await start();
      if (live) {
        expect(options).toHaveBeenCalledOnce();
        expect(button(".voice-bar")).toBeNull();
        expect(upload).not.toHaveBeenCalled();
      } else {
        expect(options).toHaveBeenLastCalledWith({ audioBitsPerSecond: 32000 });
        await confirm();
        expect(upload).toHaveBeenCalledOnce();
        expect(input().value).toBe("a green tree");
      }
      expect(stop).toHaveBeenCalledOnce();
    } finally {
      startup.mockRestore();
    }
  });

  it.each(["throws", "hangs", "inactive", "cancel"])("releases the mic when stop %s and ignores a late final chunk", async (scenario) => {
    await start();
    const recorder = recorders[0];
    if (scenario === "inactive") recorder.state = "inactive";
    recorder.stop = () => { if (scenario === "throws") throw new Error("stop failed"); };
    await confirm();
    if (scenario === "cancel") await cancel();
    if (scenario === "hangs") await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(button(".voice-bar")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      recorder.ondataavailable?.({ data: audio });
      recorder.onstop?.();
    });
    expect(upload).not.toHaveBeenCalled();
    expect(input().value).toBe("a red tree");
  });

  it("keeps the microphone alive through an asynchronous final chunk", async () => {
    await start();
    const recorder = recorders[0];
    recorder.stop = () => { recorder.state = "inactive"; };
    await confirm();
    expect(stop).not.toHaveBeenCalled();
    await act(async () => {
      recorder.ondataavailable?.({ data: audio });
      recorder.onstop?.();
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    expect(input().value).toBe("a green tree");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out a stalled transcription even if the network ignores cancellation", async () => {
    const response = Promise.withResolvers<Response>();
    upload.mockReturnValue(response.promise);
    await start();
    await confirm();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(button(".voice-spinner")).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(button(".voice-bar")).toBeNull();
    expect(upload.mock.calls[0][1].signal.aborted).toBe(true);
    expect(button('[role="alert"]').textContent).toContain("Could not transcribe");
    await act(async () => response.resolve(Response.json({ text: "late" })));
    expect(input().value).toBe("a red tree");
    expect(upload).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["cancel", "escape", "switch", "sign-out", "other tab", "unmount", "device disconnected"])("discards audio on %s", async (action) => {
    await start();
    await act(async () => {
      switch (action) {
        case "escape": document.dispatchEvent(Object.assign(new window.Event("keydown"), { key: "Escape" })); break;
        case "switch": root.render(<Composer id="b" />); break;
        case "sign-out": notifyOtherTabsIdentityChanged(); break;
        case "other tab": window.dispatchEvent(Object.assign(new window.Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY })); break;
        case "unmount": root.render(null); break;
        case "device disconnected": recorders[0].stop(); break;
        default: button(".voice-bar button").click();
      }
    });
    expect(stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(upload).not.toHaveBeenCalled();
    if (action !== "unmount") expect(input().value).toBe("a red tree");
  });

  it("inserts a late result without stealing focus from the note editor", async () => {
    const response = Promise.withResolvers<Response>();
    upload.mockReturnValue(response.promise);
    await start();
    await confirm();
    const title = document.createElement("textarea");
    document.body.append(title);
    Object.defineProperty(document, "activeElement", { configurable: true, value: title });
    await act(async () => response.resolve(Response.json({ text: "green" })));
    expect(input().value).toBe("a green tree");
    expect(focus).not.toHaveBeenCalled();
  });

  it("stops recording if search or another modal covers the composer", async () => {
    await start();
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    await act(async () => { modal.dispatchEvent(new window.Event("focusin", { bubbles: true })); });
    expect(stop).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    expect(input().value).toBe("a red tree");
  });

  it("ignores delayed microphone permission after cancellation", async () => {
    const permission = Promise.withResolvers<MediaStream>();
    getUserMedia.mockReturnValue(permission.promise);
    await start();
    expect(button(".voice-confirm").disabled).toBe(true);
    await cancel();
    await act(async () => permission.resolve(stream as unknown as MediaStream));
    expect(stop).toHaveBeenCalledOnce();
    expect(options).not.toHaveBeenCalled();
  });

  it("respects embedded AI consent before requesting a microphone", async () => {
    consent.mockResolvedValue(false);
    await start();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(button(".voice-bar")).toBeNull();
  });

  it("hides the mic in older native editors even when browser recording is supported", async () => {
    document.documentElement.dataset.native = "legacy";
    await act(async () => root.render(<Composer />));
    expect(button(".voice-mic")).toBeNull();
  });

  it("points embedded microphone denials to the app settings", async () => {
    document.documentElement.dataset.native = "true";
    getUserMedia.mockRejectedValue({ name: "NotAllowedError" });
    await start();
    expect(button('[role="alert"]').textContent).toContain("Allow NoteFable to use your microphone in Settings");
  });

  it.each(["recording", "transcribing"])("cancels embedded %s on backgrounding", async (phase) => {
    document.documentElement.dataset.native = "true";
    const response = Promise.withResolvers<Response>();
    upload.mockReturnValue(response.promise);
    await start();
    if (phase === "transcribing") await confirm();
    await act(async () => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    expect(stop).toHaveBeenCalledOnce();
    if (phase === "transcribing") {
      expect(upload.mock.calls[0][1].signal.aborted).toBe(true);
      await act(async () => response.resolve(Response.json({ text: "late" })));
    } else expect(upload).not.toHaveBeenCalled();
    expect(input().value).toBe("a red tree");
    expect(button(".voice-bar")).toBeNull();
  });

  it.each(["cancel", "switch"])("aborts transcription on %s even when the response arrives late", async (action) => {
    const response = Promise.withResolvers<Response>();
    upload.mockReturnValue(response.promise);
    await start();
    await confirm();
    expect(button(".voice-confirm").disabled).toBe(true);
    expect(button(".voice-spinner")).toBeTruthy();
    expect(stop).toHaveBeenCalledOnce();
    if (action === "switch") await act(async () => root.render(<Composer id="b" />));
    else await cancel();
    expect(upload.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => response.resolve(Response.json({ text: "late" })));
    expect(input().value).toBe("a red tree");
    expect(focus).not.toHaveBeenCalled();
  });

  it.each(["NotAllowedError", "PermissionDeniedError", "NotFoundError"])("explains %s", async (name) => {
    getUserMedia.mockRejectedValue({ name });
    await start();
    expect(button('[role="alert"]').textContent).toContain(name === "NotFoundError" ? "No microphone" : "access was denied");
  });

  it.each([0, 4, MAX_VOICE_AUDIO_BYTES + 1])("discards unusable recordings of %i bytes", async (size) => {
    audio = new Blob([new Uint8Array(size)]);
    await start();
    await confirm();
    expect(upload).not.toHaveBeenCalled();
    expect(button('[role="alert"]').textContent).toContain(size > MAX_VOICE_AUDIO_BYTES ? "too long" : "No audio");
  });

  it("shows a notice for silence and a safe error for an unsuccessful request", async () => {
    upload.mockResolvedValueOnce(Response.json({ text: "" })).mockResolvedValueOnce(Response.json({ error: "Limit reached" }, { status: 429 }));
    await start();
    await confirm();
    expect(button('[role="status"]').textContent).toBe("No speech detected.");
    await start();
    await confirm();
    expect(button('[role="alert"]').textContent).toBe("Limit reached");
    expect(input().value).toBe("a red tree");
  });
});
