// The orb: one canvas that is the idle presence, the microphone visualizer,
// the RGB "thinking" animation and the voice visualizer, blending between them.

const TAU = Math.PI * 2;
const POINTS = 180;
const BARS = 72;
const MODES = ['idle', 'listening', 'thinking', 'speaking'];

export class Orb {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ micLevel: () => number, micWave: () => Float32Array | null, voiceLevel: () => number, voiceSpectrum: () => Uint8Array | null }} sources
   */
  constructor(canvas, sources) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.sources = sources;
    this.mode = 'idle';
    this.weights = { idle: 1, listening: 0, thinking: 0, speaking: 0 };
    this.mic = 0;
    this.voice = 0;
    this.bars = new Float32Array(BARS);
    this.skipped = 0;
    this.last = performance.now();
    this.frame = this.frame.bind(this);
    requestAnimationFrame(this.frame);
  }

  setMode(mode) {
    this.mode = MODES.includes(mode) ? mode : 'thinking';
  }

  frame(now) {
    requestAnimationFrame(this.frame);
    // The idle ring barely moves; drawing it at a third of the frame rate keeps an always-open app cheap.
    if (this.mode === 'idle' && this.weights.idle > 0.995 && ++this.skipped % 3) return;
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    const t = now / 1000;
    const w = this.weights;
    for (const mode of MODES) w[mode] += ((this.mode === mode ? 1 : 0) - w[mode]) * Math.min(1, dt * 5);
    this.mic += (this.sources.micLevel() - this.mic) * Math.min(1, dt * 14);
    this.voice += (this.sources.voiceLevel() - this.voice) * Math.min(1, dt * 16);

    const { ctx, canvas } = this;
    const size = canvas.width;
    const c = size / 2;
    const radius = size * 0.265;
    const breath = 0.5 + 0.5 * Math.sin(t * 1.25);
    const energy = w.idle * 0.1 * breath + w.listening * (0.25 + this.mic * 0.75) + w.thinking * 0.6 + w.speaking * (0.25 + this.voice * 0.75);

    ctx.clearRect(0, 0, size, size);
    ctx.globalCompositeOperation = 'lighter';

    const hue = w.idle * 208 + w.listening * 186 + w.speaking * 258 + w.thinking * ((t * 80) % 360);
    const spread = w.idle * 5 + (w.listening + w.speaking) * 16 + w.thinking * 120;

    // soft core glow
    const glow = ctx.createRadialGradient(c, c, radius * 0.2, c, c, radius * 1.9);
    glow.addColorStop(0, `hsla(${hue}, 95%, 62%, ${0.05 + energy * 0.2})`);
    glow.addColorStop(0.55, `hsla(${hue + spread * 0.5}, 95%, 55%, ${0.02 + energy * 0.09})`);
    glow.addColorStop(1, 'hsla(0, 0%, 0%, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, size, size);

    const wave = w.listening > 0.02 ? this.sources.micWave() : null;

    // three colour-split rings; they drift apart into an RGB swirl while thinking
    for (let layer = 0; layer < 3; layer++) {
      const layerHue = hue + (layer - 1) * spread;
      ctx.beginPath();
      for (let i = 0; i <= POINTS; i++) {
        const j = i % POINTS;
        const a = (j / POINTS) * TAU;
        let offset = w.idle * 0.012 * Math.sin(a * 2 + t * 0.6 + layer * 0.5);
        offset +=
          w.thinking *
          (0.085 * Math.sin(a * 3 + t * 2.2 + layer * 2.1) + 0.055 * Math.sin(a * 5 - t * 3.1 + layer * 1.3) + 0.03 * Math.sin(a * 9 + t * 4.3 + layer * 0.7));
        if (wave) {
          // mirror the waveform so the ring closes seamlessly
          const half = POINTS / 2;
          const index = Math.floor(((j <= half ? j : POINTS - j) / half) * (wave.length / 2 - 3)) + 1;
          const sample = (wave[index - 1] + wave[index] + wave[index + 1]) / 3;
          const ripple = Math.max(-0.16, Math.min(0.16, sample * 0.45));
          offset += w.listening * (ripple + this.mic * 0.06 + 0.01 * Math.sin(a * 6 + t * 3 + layer));
        }
        offset += w.speaking * (this.voice * 0.07 + 0.008 * Math.sin(a * 4 - t * 2 + layer));
        const r = radius * (1 + offset);
        const x = c + Math.cos(a - Math.PI / 2) * r;
        const y = c + Math.sin(a - Math.PI / 2) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      const alpha = 0.3 + 0.6 * Math.min(1, energy * 1.4);
      ctx.strokeStyle = `hsla(${layerHue}, 100%, 64%, ${alpha})`;
      ctx.shadowColor = `hsla(${layerHue}, 100%, 60%, 0.95)`;
      ctx.shadowBlur = 14 + energy * 46;
      ctx.lineWidth = 2.5 + energy * 3.5;
      ctx.stroke();
    }

    // thinking: orbiting RGB arcs
    if (w.thinking > 0.01) {
      ctx.lineCap = 'round';
      for (let i = 0; i < 3; i++) {
        const start = t * (1.5 + i * 0.45) * (i % 2 ? -1 : 1) + i * 2.09;
        ctx.beginPath();
        ctx.arc(c, c, radius * (1.28 + i * 0.12), start, start + 0.9 + 0.5 * Math.sin(t * 1.7 + i));
        ctx.strokeStyle = `hsla(${(t * 80 + i * 120) % 360}, 100%, 62%, ${0.75 * w.thinking})`;
        ctx.shadowColor = ctx.strokeStyle;
        ctx.shadowBlur = 30;
        ctx.lineWidth = 4;
        ctx.stroke();
      }
    }

    // listening: ripples pushed outward by the voice
    if (w.listening > 0.01) {
      for (let i = 0; i < 3; i++) {
        const phase = (t * 0.55 + i / 3) % 1;
        ctx.beginPath();
        ctx.arc(c, c, radius * (1.12 + phase * 0.62), 0, TAU);
        ctx.strokeStyle = `hsla(186, 100%, 66%, ${(1 - phase) * (0.1 + this.mic * 0.5) * w.listening})`;
        ctx.shadowBlur = 0;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }

    // speaking: radial spectrum bars
    if (w.speaking > 0.01) {
      const spectrum = this.sources.voiceSpectrum();
      const half = BARS / 2;
      ctx.lineCap = 'round';
      ctx.shadowBlur = 16;
      for (let i = 0; i < BARS; i++) {
        const k = i < half ? i : BARS - 1 - i;
        const target = spectrum ? Math.pow(spectrum[1 + k] / 255, 1.5) : 0;
        this.bars[i] += (target - this.bars[i]) * Math.min(1, dt * (target > this.bars[i] ? 30 : 9));
        const length = radius * (0.03 + this.bars[i] * 0.52);
        const a = ((i + 0.5) / BARS) * TAU - Math.PI / 2;
        const r0 = radius * 1.16;
        const barHue = 188 + (k / half) * 140;
        ctx.beginPath();
        ctx.moveTo(c + Math.cos(a) * r0, c + Math.sin(a) * r0);
        ctx.lineTo(c + Math.cos(a) * (r0 + length), c + Math.sin(a) * (r0 + length));
        ctx.strokeStyle = `hsla(${barHue}, 100%, 66%, ${(0.35 + this.bars[i] * 0.65) * w.speaking})`;
        ctx.shadowColor = ctx.strokeStyle;
        ctx.lineWidth = 5;
        ctx.stroke();
      }
    }

    ctx.shadowBlur = 0;
    ctx.globalCompositeOperation = 'source-over';
  }
}
