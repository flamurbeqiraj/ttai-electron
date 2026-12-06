'use strict';
// The built-in voice: Kokoro (82M parameters, Apache 2.0) running on this PC's
// processor, so a local setup can speak without a speech API on the model
// server. The model (90 MB) is downloaded once from Hugging Face, checked
// against the hashes below, and then runs in its own process (voice-worker.js).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MODEL_ID = 'kokoro-82m-v1.0';
// A fixed revision, so the files are exactly the ones these hashes were taken from.
const SOURCE = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/1939ad2a8e416c0acfeecc08a694d14ef25f2231';
const FILES = [
  { name: 'config.json', size: 44, sha256: 'df34b4f930b23447cd4dc410fabfb42eb3f24e803e6c3f97d618fb359380a36f' },
  { name: 'tokenizer.json', size: 3497, sha256: '77a02c8e164413299b4b4c403b14f8e0e1c1b727db4d46a09d6327b861060a34' },
  { name: 'tokenizer_config.json', size: 113, sha256: 'be1cb066d6ef6b074b3f15e6a6dd21ac88ff3cdaedf325f0aaed686c70f75d20' },
  { name: 'onnx/model_quantized.onnx', size: 92361116, sha256: 'fbae9257e1e05ffc727e951ef9b9c98418e6d79f1c9b6b13bd59f5c9028a1478' },
];
const TOTAL_BYTES = FILES.reduce((sum, file) => sum + file.size, 0);

const AUDIO_CHUNK_BYTES = 9600;
// No data for this long means the download is stuck.
const STALL_MS = 30_000;
// The model takes about 300 MB of memory; it is let go when nobody has spoken for a while.
const IDLE_MS = 5 * 60_000;

/** Downloads `url` to `target` (through a .download file), failing unless size and hash match. */
async function fetchFile(url, target, expected, onBytes, signal) {
  const tmp = `${target}.download`;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const stall = new AbortController();
  let timer = setTimeout(() => stall.abort(), STALL_MS);
  const out = fs.createWriteStream(tmp);
  try {
    const response = await fetch(url, { signal: AbortSignal.any([signal, stall.signal]) });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    for await (const chunk of response.body) {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(), STALL_MS);
      hash.update(chunk);
      size += chunk.length;
      if (size > expected.size) throw new Error('the file is larger than expected');
      if (!out.write(chunk)) await new Promise((resolve) => out.once('drain', resolve));
      onBytes(chunk.length);
    }
    await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
    if (size !== expected.size || hash.digest('hex') !== expected.sha256) throw new Error('the downloaded file is not the expected one');
    await fs.promises.rename(tmp, target);
  } catch (error) {
    out.destroy();
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw stall.signal.aborted ? new Error('the download stopped responding') : error;
  } finally {
    clearTimeout(timer);
  }
}

class BuiltinVoice {
  /**
   * @param {{ dir: string, onDownload?: (state: { percent?: number, done?: boolean, error?: string }) => void }} options
   *   `dir` is where the model is kept; `onDownload` hears how the download is going.
   */
  constructor({ dir, onDownload = () => {} }) {
    this.root = dir;
    this.dir = path.join(dir, MODEL_ID);
    this.onDownload = onDownload;
    this.downloaded = false;
    this.preparing = null;
    this.abort = new AbortController();
    this.child = null;
    this.jobs = new Map();
    this.nextId = 1;
    this.idleTimer = null;
  }

  /** Whether the model is on this PC (files that were checked when they were downloaded). */
  ready() {
    this.downloaded ||= FILES.every((file) => {
      try {
        return fs.statSync(path.join(this.dir, file.name)).size === file.size;
      } catch {
        return false;
      }
    });
    return this.downloaded;
  }

  /** Downloads whatever is missing. Safe to call any number of times. */
  prepare() {
    if (this.ready()) return Promise.resolve();
    this.preparing ??= this.download().finally(() => {
      this.preparing = null;
    });
    return this.preparing;
  }

  async download() {
    let received = 0;
    let shown = -1;
    const report = (bytes) => {
      received += bytes;
      const percent = Math.min(99, Math.floor((received / TOTAL_BYTES) * 100));
      // Every tenth is enough to show that it moves.
      if (percent >= shown + 10) {
        shown = percent - (percent % 10);
        this.onDownload({ percent: shown });
      }
    };
    try {
      report(0);
      for (const file of FILES) {
        const target = path.join(this.dir, file.name);
        const present = await fs.promises.stat(target).then((stat) => stat.size === file.size, () => false);
        if (present) report(file.size);
        else await fetchFile(`${SOURCE}/${file.name}`, target, file, report, this.abort.signal);
      }
      this.downloaded = true;
      this.onDownload({ done: true });
    } catch (error) {
      const message = /fetch failed|ENOTFOUND|ECONNRE|ETIMEDOUT/i.test(String(error.cause?.message || error.message))
        ? 'the voice could not be downloaded: huggingface.co could not be reached'
        : `the voice could not be downloaded (${error.message})`;
      if (!this.abort.signal.aborted) this.onDownload({ error: message });
      throw new Error(message);
    }
  }

  /** Starts the voice process and loads the model, so the first sentence is not kept waiting. */
  warm() {
    if (this.ready() && !this.abort.signal.aborted) this.process().postMessage({ type: 'load' });
  }

  process() {
    this.touch();
    if (this.child) return this.child;
    const { utilityProcess } = require('electron');
    const child = utilityProcess.fork(path.join(__dirname, 'voice-worker.js'), [this.root, MODEL_ID], { serviceName: 'Voice' });
    this.child = child;
    child.on('message', (message) => {
      const job = this.jobs.get(message.id);
      if (!job) return;
      if (message.type === 'audio') {
        const pcm = Buffer.from(message.pcm.buffer, message.pcm.byteOffset, message.pcm.byteLength);
        for (let offset = 0; offset < pcm.length; offset += AUDIO_CHUNK_BYTES) job.onAudio(pcm.subarray(offset, offset + AUDIO_CHUNK_BYTES));
      } else {
        this.jobs.delete(message.id);
        this.touch();
        if (message.type === 'done') job.resolve();
        else job.reject(new Error(message.message || 'the built-in voice failed'));
      }
    });
    child.on('exit', () => {
      if (this.child !== child) return;
      this.child = null;
      for (const job of this.jobs.values()) job.reject(new Error('the built-in voice stopped unexpectedly'));
      this.jobs.clear();
    });
    return child;
  }

  /** Puts off letting go of the model. */
  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.jobs.size) this.touch();
      else this.stop();
    }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  /**
   * Speaks `text` with one of the model's voices.
   * @returns {{ done: Promise<void>, cancel: () => void }}  `done` settles once all audio went to `onAudio`
   */
  speak(text, voice, onAudio) {
    const id = this.nextId++;
    let cancelled = false;
    let finish = () => {};
    const done = (async () => {
      await this.prepare();
      if (cancelled) return;
      await new Promise((resolve, reject) => {
        finish = resolve;
        this.jobs.set(id, { resolve, reject, onAudio: (pcm) => !cancelled && onAudio(pcm) });
        this.process().postMessage({ type: 'speak', id, text, voice });
      });
    })();
    return {
      done,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        // The sentence being generated is finished, then thrown away; nothing after it is started.
        if (this.jobs.delete(id)) this.child?.postMessage({ type: 'cancel', id });
        finish();
      },
    };
  }

  stop() {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = null;
    for (const job of this.jobs.values()) job.reject(new Error('The voice session was closed'));
    this.jobs.clear();
    child?.kill();
  }

  dispose() {
    this.abort.abort();
    this.stop();
  }
}

/** One spoken text through the built-in voice: same shape as the other voice sessions. */
class BuiltinVoiceSession {
  constructor({ engine, voice }) {
    this.engine = engine;
    this.voice = voice;
    this.closed = false;
    this.job = null;
  }

  /** Speaks `text`; resolves once all audio has been delivered to `onAudio`. */
  async speak(text, onAudio) {
    if (this.closed) throw new Error('The voice session was closed');
    this.job = this.engine.speak(text, this.voice, onAudio);
    await this.job.done;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.job?.cancel();
  }
}

module.exports = { BuiltinVoice, BuiltinVoiceSession };
