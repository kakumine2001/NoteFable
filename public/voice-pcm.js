// Run at the device rate (some browsers cannot connect a microphone to a
// different-rate context). Average each interval, carrying phase across blocks.
class VoicePCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.phase = this.sum = this.count = this.used = 0;
    this.bytes = new DataView(new ArrayBuffer(3200));
    this.port.onmessage = () => {
      this.flush();
      this.port.postMessage(null);
      this.ended = true;
    };
  }

  flush() {
    if (!this.used) return;
    const buffer = this.bytes.buffer.slice(0, this.used);
    this.port.postMessage(buffer, [buffer]);
    this.used = 0;
  }

  process(inputs) {
    if (this.ended) return false;
    const mono = inputs[0][0];
    if (!mono) return true;
    for (const sample of mono) {
      this.sum += sample;
      this.count++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      const scaled = Math.round(this.sum / this.count * 32768);
      this.bytes.setInt16(this.used, Math.max(-32768, Math.min(32767, scaled)), true);
      this.sum = this.count = 0;
      this.used += 2;
      if (this.used === this.bytes.byteLength) this.flush();
    }
    return true;
  }
}

registerProcessor("voice-pcm", VoicePCM);
