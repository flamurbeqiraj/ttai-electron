// Microphone capture: 24 kHz mono frames, a short rolling history (so the words
// right after the wake word are never lost) and local speech/silence detection.

export const SAMPLE_RATE = 24000;
export const FRAME_MS = 20;

const HISTORY_FRAMES = 150; // 3 s
const MIN_SPEECH_RMS = 0.012;
const SPEECH_OVER_NOISE = 3.2;
const FRAMES_TO_START = 3;
const FRAMES_TO_STOP = 10;
const STUCK_SPEECH_FRAMES = 12_000 / FRAME_MS;

export function toPcm16(frames) {
  const total = frames.reduce((sum, frame) => sum + frame.length, 0);
  const pcm = new Int16Array(total);
  let offset = 0;
  for (const frame of frames) {
    for (let i = 0; i < frame.length; i++) {
      const sample = Math.max(-1, Math.min(1, frame[i]));
      pcm[offset++] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
    }
  }
  return new Uint8Array(pcm.buffer);
}

export class Mic {
  constructor() {
    this.listeners = new Set();
    this.history = [];
    this.sequence = 0;
    this.level = 0;
    this.noise = 0.004;
    this.speaking = false;
    this.loudRun = 0;
    this.quietRun = 0;
    this.speechRun = 0;
    this.speechFrames = 0;
    this.lastSpeechAt = 0;
    this.analyser = null;
    this.wave = null;
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      video: false,
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    this.context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
    await this.context.audioWorklet.addModule('pcm-worklet.js');
    const source = this.context.createMediaStreamSource(this.stream);

    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 512;
    this.wave = new Float32Array(this.analyser.fftSize);
    source.connect(this.analyser);

    const capture = new AudioWorkletNode(this.context, 'pcm-capture');
    capture.port.onmessage = (event) => this.handleFrame(event.data);
    const mute = this.context.createGain();
    mute.gain.value = 0;
    source.connect(capture).connect(mute).connect(this.context.destination);
    await this.context.resume();
  }

  onFrame(listener) {
    this.listeners.add(listener);
  }

  handleFrame(frame) {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    this.level += (Math.min(1, rms * 7) - this.level) * 0.45;

    // The noise floor follows quiet audio quickly downward and slowly upward.
    if (!this.speaking) this.noise += (rms - this.noise) * (rms < this.noise ? 0.2 : 0.01);
    const loud = rms > Math.max(MIN_SPEECH_RMS, this.noise * SPEECH_OVER_NOISE);
    this.loudRun = loud ? this.loudRun + 1 : 0;
    this.quietRun = loud ? 0 : this.quietRun + 1;
    if (!this.speaking && this.loudRun >= FRAMES_TO_START) this.speaking = true;
    else if (this.speaking && this.quietRun >= FRAMES_TO_STOP) this.speaking = false;

    if (this.speaking) {
      this.speechFrames++;
      this.speechRun++;
      if (loud) this.lastSpeechAt = performance.now();
      // Constant loud noise is not speech: re-learn the floor instead of staying stuck.
      if (this.speechRun > STUCK_SPEECH_FRAMES) {
        this.noise = rms;
        this.speaking = false;
      }
    }
    if (!this.speaking) this.speechRun = 0;

    this.sequence++;
    this.history.push(frame);
    if (this.history.length > HISTORY_FRAMES) this.history.shift();
    for (const listener of this.listeners) listener(frame);
  }

  /** Frames captured within the last `ms` milliseconds. */
  recent(ms) {
    const count = Math.min(this.history.length, Math.ceil(ms / FRAME_MS));
    return count ? this.history.slice(-count) : [];
  }

  /** Milliseconds since speech was last heard. */
  silenceMs() {
    return performance.now() - this.lastSpeechAt;
  }

  /** Time-domain samples for the visualizer. */
  waveform() {
    if (!this.analyser) return null;
    this.analyser.getFloatTimeDomainData(this.wave);
    return this.wave;
  }
}
