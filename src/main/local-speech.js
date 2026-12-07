'use strict';
// Speech through a local server's OpenAI-compatible audio endpoints
// (/audio/transcriptions and /audio/speech). Unlike the realtime sessions these
// work on whole recordings: words appear when you stop talking, not while.

const { EventEmitter } = require('node:events');
const { splitWake } = require('./text');

const RATE = 24000;
const TRANSCRIBE_TIMEOUT_MS = 60_000;
const SPEAK_TIMEOUT_MS = 90_000;
const AUDIO_CHUNK_BYTES = 9600;
// The audio starts ~1.8 s before the wake word; by this point the phrase is on the recording.
const EARLY_CHECK_BYTES = RATE * 2 * 2.8;

/** Wraps 24 kHz mono PCM16 in a WAV header. */
function pcmToWav(pcm, rate = RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Decodes a WAV file (PCM16 or float32, any rate and channel count) to 24 kHz mono PCM16. */
function wavToPcm(wav, targetRate = RATE) {
  if (wav.length < 12 || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE') {
    throw new Error('the speech server did not return WAV audio');
  }
  let format = null;
  let data = null;
  for (let offset = 12; offset + 8 <= wav.length; ) {
    const id = wav.toString('latin1', offset, offset + 4);
    const declared = wav.readUInt32LE(offset + 4);
    // Streamed WAV files leave the data size open (0 or 0xFFFFFFFF).
    const size = Math.min(declared || wav.length, wav.length - offset - 8);
    const body = wav.subarray(offset + 8, offset + 8 + size);
    if (id === 'fmt ') format = { tag: body.readUInt16LE(0), channels: body.readUInt16LE(2), rate: body.readUInt32LE(4), bits: body.readUInt16LE(14) };
    else if (id === 'data') {
      data = body;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (!format || !data) throw new Error('the speech audio is incomplete');
  const float = format.tag === 3 && format.bits === 32;
  if (!float && format.bits !== 16) throw new Error(`unsupported speech audio format (${format.bits}-bit, type ${format.tag})`);
  const bytes = format.bits / 8;
  const frames = Math.floor(data.length / (bytes * format.channels));
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < format.channels; c++) {
      const at = (i * format.channels + c) * bytes;
      sum += float ? data.readFloatLE(at) : data.readInt16LE(at) / 32768;
    }
    mono[i] = sum / format.channels;
  }
  const length = Math.floor((frames * targetRate) / format.rate);
  const pcm = Buffer.alloc(length * 2);
  const step = format.rate / targetRate;
  for (let i = 0; i < length; i++) {
    const position = i * step;
    const index = Math.floor(position);
    const next = Math.min(index + 1, frames - 1);
    const sample = mono[index] + (mono[next] - mono[index]) * (position - index);
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), i * 2);
  }
  return pcm;
}

async function failure(response, what) {
  let detail = '';
  try {
    const body = await response.text();
    detail = JSON.parse(body)?.error?.message || body.slice(0, 200);
  } catch {
    /* no readable body */
  }
  return new Error(`${what} failed (HTTP ${response.status}${detail ? `: ${detail}` : ''})`);
}

/**
 * One listening turn against /audio/transcriptions. Same events and methods as
 * the realtime SttSession: 'verified', 'text', 'final', 'empty', 'rejected', 'error'.
 */
class LocalSttSession extends EventEmitter {
  constructor({ baseURL, model, languages, wakePhrase, requireWake, verbatim }) {
    super();
    this.options = { baseURL, model, languages, wakePhrase };
    this.verbatim = Boolean(verbatim);
    this.verified = !requireWake;
    this.closed = false;
    this.committing = false;
    this.chunks = [];
    this.bytes = 0;
    this.checked = false;
    this.abort = new AbortController();
    this.unreachable = 'The local speech server could not be reached. Is it running?';
  }

  start() {}

  confirmWake() {
    if (this.verified) return;
    this.verified = true;
    this.emit('verified');
  }

  seconds() {
    return this.bytes / (RATE * 2);
  }

  append(buffer) {
    if (this.closed || this.committing) return;
    this.chunks.push(Buffer.from(buffer));
    this.bytes += buffer.length;
    if (!this.verified && !this.checked && this.bytes >= EARLY_CHECK_BYTES) this.checkEarly();
  }

  /**
   * Looks for the wake phrase in the first seconds, so the app can show that it
   * is listening before the whole request has been said. Not finding it here
   * decides nothing: the full recording is checked at the end.
   */
  async checkEarly() {
    this.checked = true;
    try {
      const text = await this.transcribe(Buffer.concat(this.chunks));
      if (!this.closed && splitWake(text, this.options.wakePhrase).found) this.confirmWake();
    } catch {
      /* the commit reports real failures */
    }
  }

  async transcribe(pcm) {
    const { baseURL, model, languages, wakePhrase } = this.options;
    const form = new FormData();
    form.append('file', new Blob([pcmToWav(pcm)], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', model);
    form.append('response_format', 'json');
    form.append('prompt', wakePhrase);
    if (Array.isArray(languages) && languages.length) form.append('language', languages[0]);
    const response = await fetch(`${baseURL}/audio/transcriptions`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS)]),
    });
    if (!response.ok) throw await failure(response, 'Speech recognition');
    const result = await response.json();
    return String(result.text || '').trim();
  }

  /** Ends the current turn; resolves through a 'final', 'empty' or 'rejected' event. */
  async commit() {
    if (this.closed || this.committing) return;
    this.committing = true;
    const pcm = Buffer.concat(this.chunks);
    this.chunks = [];
    let text = '';
    try {
      if (pcm.length) text = await this.transcribe(pcm);
    } catch (error) {
      if (this.closed) return;
      this.close();
      this.emit('error', new Error(/fetch failed|ECONNREFUSED/i.test(String(error.cause?.message || error.message)) ? this.unreachable : error.message));
      return;
    }
    if (this.closed) return;
    this.committing = false;
    const wake = this.verbatim ? { found: false } : splitWake(text, this.options.wakePhrase);
    if (!this.verified && !wake.found) {
      this.close();
      this.emit('rejected');
      return;
    }
    this.confirmWake();
    const request = (wake.found ? wake.rest : text).trim();
    if (!request) {
      // Only the wake phrase so far: keep the session open for the actual request.
      this.emit('empty');
      return;
    }
    this.emit('text', request);
    this.close();
    this.emit('final', request);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
  }
}

/** Text to speech through /audio/speech: same shape as the realtime VoiceSession. */
class LocalVoiceSession {
  constructor({ baseURL, model }) {
    this.options = { baseURL, model };
    this.closed = false;
    this.abort = new AbortController();
  }

  /** Speaks `text`; resolves once all audio has been delivered to `onAudio`. */
  async speak(text, onAudio) {
    const { baseURL, model } = this.options;
    let response;
    try {
      response = await fetch(`${baseURL}/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, input: text, response_format: 'wav' }),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(SPEAK_TIMEOUT_MS)]),
      });
    } catch (error) {
      throw new Error(this.closed ? 'The voice session was closed' : `the local voice server could not be reached (${error.message})`);
    }
    if (!response.ok) throw await failure(response, 'Speech generation');
    const pcm = wavToPcm(Buffer.from(await response.arrayBuffer()));
    for (let offset = 0; offset < pcm.length && !this.closed; offset += AUDIO_CHUNK_BYTES) {
      onAudio(pcm.subarray(offset, offset + AUDIO_CHUNK_BYTES));
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.abort.abort();
  }
}

module.exports = { LocalSttSession, LocalVoiceSession, pcmToWav, wavToPcm };
