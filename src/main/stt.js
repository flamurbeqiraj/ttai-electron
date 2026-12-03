'use strict';
const { EventEmitter } = require('node:events');
const WebSocket = require('ws');
const { splitWake, countWords } = require('./text');

const COMPLETE_TIMEOUT_MS = 6000;
const CONNECT_TIMEOUT_MS = 10000;
const MAX_APPEND_BYTES = 24000;
// A wake-word false alarm shows up as a transcript that never contains the wake phrase.
const REJECT_AFTER_WORDS = 8;

function realtimeUrl(apiBaseUrl, query) {
  return `${apiBaseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '')}/realtime?${query}`;
}

/**
 * One live transcription session (OpenAI Realtime API, transcription intent).
 * Audio is 24 kHz mono PCM16. Words are streamed back while the user speaks;
 * `commit()` ends the turn and yields the final transcript.
 *
 * Events: 'verified' (the wake phrase was heard), 'text' (live request text),
 * 'final' (text), 'empty', 'rejected', 'error' (Error)
 */
class SttSession extends EventEmitter {
  /** @param {object} options  `verbatim`: report everything that was said, wake phrase included */
  constructor({ apiKey, apiBaseUrl, model, languages, wakePhrase, requireWake, verbatim }) {
    super();
    this.options = { apiKey, apiBaseUrl, model, languages, wakePhrase };
    this.verbatim = Boolean(verbatim);
    this.verified = !requireWake;
    this.bytes = 0;
    this.ready = false;
    this.closed = false;
    this.queue = [];
    this.items = new Map();
    this.pendingAudio = false;
    this.committing = false;
    this.completeTimer = null;
    this.connectTimer = null;
    this.ws = null;
  }

  start() {
    const { apiKey, apiBaseUrl, model, languages, wakePhrase } = this.options;
    const ws = new WebSocket(realtimeUrl(apiBaseUrl, 'intent=transcription'), {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    this.ws = ws;
    this.connectTimer = setTimeout(() => this.fail(new Error('Speech recognition did not connect in time')), CONNECT_TIMEOUT_MS);

    ws.on('open', () => {
      const transcription = { model, keywords: [wakePhrase] };
      if (Array.isArray(languages) && languages.length) transcription.languages = languages;
      this.send({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: { input: { format: { type: 'audio/pcm', rate: 24000 }, transcription, turn_detection: null } },
        },
      });
    });
    ws.on('message', (data) => {
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.handle(event);
    });
    ws.on('unexpected-response', (_request, response) => {
      const hint = response.statusCode === 401 ? 'the API key was rejected' : `HTTP ${response.statusCode}`;
      this.fail(new Error(`Speech recognition could not connect (${hint})`));
    });
    ws.on('error', (error) => this.fail(new Error(`Speech recognition connection failed: ${error.message}`)));
    ws.on('close', () => {
      if (!this.closed) this.fail(new Error('Speech recognition connection closed unexpectedly'));
    });
  }

  send(event) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  handle(event) {
    switch (event.type) {
      case 'session.updated':
        clearTimeout(this.connectTimer);
        this.ready = true;
        for (const chunk of this.queue) this.sendAudio(chunk);
        this.queue = [];
        if (this.committing) this.send({ type: 'input_audio_buffer.commit' });
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.item(event.item_id).text += event.delta || '';
        this.publish();
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        const item = this.item(event.item_id);
        item.text = event.transcript || '';
        item.done = true;
        this.publish();
        if (this.committing) this.finish();
        break;
      }
      case 'conversation.item.input_audio_transcription.failed':
        this.item(event.item_id).done = true;
        if (this.committing) this.finish();
        break;
      case 'error': {
        const error = event.error || {};
        if (/commit_empty|buffer.*empty/i.test(`${error.code} ${error.message}`)) {
          if (this.committing) this.finish();
        } else {
          this.fail(new Error(error.message || 'Speech recognition error'));
        }
        break;
      }
      default:
        break;
    }
  }

  item(id) {
    if (!this.items.has(id)) this.items.set(id, { text: '', done: false });
    return this.items.get(id);
  }

  transcript() {
    return [...this.items.values()]
      .map((item) => item.text.trim())
      .filter(Boolean)
      .join(' ');
  }

  /** Emits the live request text (wake phrase removed) or rejects a false wake-up. */
  publish() {
    if (this.closed) return;
    const text = this.transcript();
    const wake = this.verbatim ? { found: false } : splitWake(text, this.options.wakePhrase);
    if (!this.verified) {
      if (wake.found) {
        this.confirmWake();
      } else {
        if (countWords(text) >= REJECT_AFTER_WORDS) this.reject();
        return;
      }
    }
    this.emit('text', wake.found ? wake.rest : text);
  }

  /** The wake phrase was really said: from here on the session is a request. */
  confirmWake() {
    if (this.verified) return;
    this.verified = true;
    this.emit('verified');
  }

  /** Seconds of audio sent so far (what transcription is billed by). */
  seconds() {
    return this.bytes / 48000;
  }

  append(buffer) {
    if (this.closed || this.committing) return;
    this.bytes += buffer.length;
    this.pendingAudio = true;
    if (this.ready) this.sendAudio(buffer);
    else this.queue.push(buffer);
  }

  sendAudio(buffer) {
    for (let offset = 0; offset < buffer.length; offset += MAX_APPEND_BYTES) {
      this.send({
        type: 'input_audio_buffer.append',
        audio: buffer.subarray(offset, offset + MAX_APPEND_BYTES).toString('base64'),
      });
    }
  }

  /** Ends the current turn; resolves through a 'final', 'empty' or 'rejected' event. */
  commit() {
    if (this.closed || this.committing) return;
    this.committing = true;
    if (!this.pendingAudio) {
      this.finish();
      return;
    }
    if (this.ready) this.send({ type: 'input_audio_buffer.commit' });
    this.completeTimer = setTimeout(() => this.finish(), COMPLETE_TIMEOUT_MS);
  }

  finish() {
    if (this.closed || !this.committing) return;
    clearTimeout(this.completeTimer);
    this.committing = false;
    this.pendingAudio = false;
    const text = this.transcript();
    const wake = this.verbatim ? { found: false } : splitWake(text, this.options.wakePhrase);
    if (!this.verified && !wake.found) {
      this.reject();
      return;
    }
    this.confirmWake();
    const request = (wake.found ? wake.rest : text).trim();
    if (!request) {
      // Only the wake phrase so far: keep the session open for the actual request.
      this.items.clear();
      this.emit('empty');
      return;
    }
    this.close();
    this.emit('final', request);
  }

  reject() {
    if (this.closed) return;
    this.close();
    this.emit('rejected');
  }

  fail(error) {
    if (this.closed) return;
    this.close();
    this.emit('error', error);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.completeTimer);
    clearTimeout(this.connectTimer);
    try {
      this.ws?.close();
    } catch {
      /* already closed */
    }
  }
}

module.exports = { SttSession, realtimeUrl };
