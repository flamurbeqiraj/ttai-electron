// Offline wake-word detection. The engine lives in a hidden frame (wake.html)
// with its own content-security policy; this class feeds it microphone audio.
// Nothing leaves the PC while waiting for the wake phrase.

import { SAMPLE_RATE } from './mic.js';

const BATCH_FRAMES = 5; // feed the recogniser 100 ms at a time
const LOAD_TIMEOUT_MS = 120_000;

export class WakeWord {
  /**
   * @param {{ modelUrl: string, phrase: string, onWake: () => void, onName: () => void }} options
   *   `onName` fires for the assistant's name alone, and only while listenForName(true).
   */
  constructor({ modelUrl, phrase, onWake, onName }) {
    this.modelUrl = modelUrl;
    this.phrase = phrase.trim().toLowerCase();
    this.onWake = onWake;
    this.onName = onName;
    this.target = null;
    this.batch = [];
  }

  load() {
    return new Promise((resolve, reject) => {
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.src = 'wake.html';
      const timer = setTimeout(() => reject(new Error('the wake word engine did not start')), LOAD_TIMEOUT_MS);
      window.addEventListener('message', (event) => {
        if (event.source !== frame.contentWindow || event.origin !== window.location.origin) return;
        const message = event.data;
        if (message.type === 'loaded') {
          frame.contentWindow.postMessage(
            { type: 'init', modelUrl: this.modelUrl, sampleRate: SAMPLE_RATE, wakePhrase: this.phrase },
            window.location.origin,
          );
        } else if (message.type === 'ready') {
          clearTimeout(timer);
          this.target = frame.contentWindow;
          resolve();
        } else if (message.type === 'error') {
          clearTimeout(timer);
          reject(new Error(message.message));
        } else if (message.type === 'wake') {
          this.onWake();
        } else if (message.type === 'name') {
          this.onName?.();
        }
      });
      document.body.appendChild(frame);
    });
  }

  /** The assistant was renamed: listen for the new phrase from now on. */
  setPhrase(phrase) {
    this.phrase = phrase.trim().toLowerCase();
    this.target?.postMessage({ type: 'phrase', wakePhrase: this.phrase }, window.location.origin);
  }

  /** While a command waits for a spoken answer, the name alone is reported. */
  listenForName(enabled) {
    this.target?.postMessage({ type: 'mode', name: Boolean(enabled) }, window.location.origin);
  }

  feed(frame) {
    if (!this.target) return;
    this.batch.push(frame);
    if (this.batch.length < BATCH_FRAMES) return;
    const samples = new Float32Array(this.batch.length * frame.length);
    this.batch.forEach((part, index) => samples.set(part, index * frame.length));
    this.batch = [];
    this.target.postMessage({ type: 'audio', samples, sampleRate: SAMPLE_RATE }, window.location.origin, [samples.buffer]);
  }
}
