// Plays the assistant's voice as it streams in (24 kHz mono PCM16) and exposes
// an analyser for the voice visualizer.

const SOURCE_RATE = 24000;
const LEAD_SECONDS = 0.08;

export class Player {
  constructor(onIdle) {
    this.onIdle = onIdle;
    this.context = new AudioContext({ latencyHint: 'interactive' });
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.6;
    this.analyser.connect(this.context.destination);
    this.spectrum = new Uint8Array(this.analyser.frequencyBinCount);
    this.sources = new Set();
    this.open = 0;
    this.nextTime = 0;
    this.carry = null;
  }

  get active() {
    return this.open > 0 || this.sources.size > 0;
  }

  begin() {
    this.open++;
    this.carry = null;
    this.context.resume();
  }

  /** @param {Uint8Array} bytes little-endian PCM16 */
  push(bytes) {
    if (this.carry) {
      const joined = new Uint8Array(this.carry.length + bytes.length);
      joined.set(this.carry);
      joined.set(bytes, this.carry.length);
      bytes = joined;
      this.carry = null;
    }
    if (bytes.length % 2) {
      this.carry = bytes.slice(bytes.length - 1);
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (!bytes.length) return;

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = bytes.length / 2;
    const buffer = this.context.createBuffer(1, count, SOURCE_RATE);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < count; i++) channel[i] = view.getInt16(i * 2, true) / 0x8000;

    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.analyser);
    const startAt = Math.max(this.nextTime, this.context.currentTime + LEAD_SECONDS);
    source.start(startAt);
    this.nextTime = startAt + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      this.settle();
    };
  }

  /** Marks one utterance as fully received. */
  finish() {
    this.open = Math.max(0, this.open - 1);
    this.settle();
  }

  settle() {
    if (!this.active) this.onIdle();
  }

  stop() {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        /* not started yet */
      }
    }
    this.sources.clear();
    this.open = 0;
    this.nextTime = 0;
    this.carry = null;
  }

  level() {
    if (!this.sources.size) return 0;
    this.analyser.getByteFrequencyData(this.spectrum);
    let sum = 0;
    for (let i = 1; i < 40; i++) sum += this.spectrum[i];
    return Math.min(1, sum / (39 * 150));
  }

  frequencies() {
    return this.sources.size ? this.spectrum : null;
  }
}
