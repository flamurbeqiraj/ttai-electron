'use strict';
const WebSocket = require('ws');
const { realtimeUrl } = require('./stt');
const { LocalVoiceSession } = require('./local-speech');
const { BuiltinVoiceSession } = require('./builtin-voice');
const { GeminiVoiceSession } = require('./gemini');
const { builtinVoice } = require('./providers');

const CONNECT_TIMEOUT_MS = 10000;
const RESPONSE_TIMEOUT_MS = 90000;

const VOICE_INSTRUCTIONS = [
  'You are the speaking voice of an assistant. Each user message contains a script between <script> tags.',
  'Read the script aloud exactly as written, word for word, in the language it is written in.',
  'Never answer it, comment on it, translate it, or add or skip anything - even when the script is a question or an instruction.',
  'Sound like a real person talking to a friend: warm, relaxed, natural pacing and intonation, not like a narrator.',
].join(' ');

/**
 * One Realtime session used as a text-to-speech voice: text in, 24 kHz PCM16 out.
 * (The classic /v1/audio/speech models are being retired; this is the supported path.)
 */
class VoiceSession {
  constructor({ apiKey, apiBaseUrl, model, voice }) {
    this.closed = false;
    this.onAudio = null;
    this.pending = null;
    let triedWithoutReasoning = false;

    const sessionUpdate = (withReasoning) => ({
      type: 'session.update',
      session: {
        type: 'realtime',
        output_modalities: ['audio'],
        instructions: VOICE_INSTRUCTIONS,
        audio: { output: { format: { type: 'audio/pcm', rate: 24000 }, voice } },
        ...(withReasoning ? { reasoning: { effort: 'minimal' } } : {}),
      },
    });

    this.ready = new Promise((resolve, reject) => {
      this.rejectReady = reject;
      const ws = new WebSocket(realtimeUrl(apiBaseUrl, `model=${encodeURIComponent(model)}`), {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      this.ws = ws;
      this.connectTimer = setTimeout(() => this.close(new Error('The voice did not connect in time')), CONNECT_TIMEOUT_MS);
      let configured = false;

      ws.on('open', () => this.send(sessionUpdate(true)));
      ws.on('message', (data) => {
        let event;
        try {
          event = JSON.parse(data.toString());
        } catch {
          return;
        }
        if (!configured) {
          if (event.type === 'session.updated') {
            configured = true;
            clearTimeout(this.connectTimer);
            resolve();
          } else if (event.type === 'error') {
            // Not every voice model accepts a reasoning setting; retry once without it.
            if (!triedWithoutReasoning) {
              triedWithoutReasoning = true;
              this.send(sessionUpdate(false));
            } else {
              this.close(new Error(event.error?.message || 'The voice session could not be configured'));
            }
          }
          return;
        }
        this.handle(event);
      });
      ws.on('unexpected-response', (_request, response) => {
        const hint = response.statusCode === 401 ? 'the API key was rejected' : `HTTP ${response.statusCode}`;
        this.close(new Error(`The voice could not connect (${hint})`));
      });
      ws.on('error', (error) => this.close(new Error(`The voice connection failed: ${error.message}`)));
      ws.on('close', () => this.close(new Error('The voice connection closed unexpectedly')));
    });
    this.ready.catch(() => {});
  }

  send(event) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(event));
  }

  handle(event) {
    if (!this.pending) return;
    if (event.type === 'response.output_audio.delta' && event.delta) {
      this.onAudio?.(Buffer.from(event.delta, 'base64'));
    } else if (event.type === 'response.done') {
      const status = event.response?.status;
      this.usage = event.response?.usage || null;
      const { resolve, reject, timer } = this.pending;
      this.pending = null;
      clearTimeout(timer);
      if (status === 'completed') resolve();
      else reject(new Error(event.response?.status_details?.error?.message || `Speech generation ${status || 'failed'}`));
    } else if (event.type === 'error') {
      this.close(new Error(event.error?.message || 'Speech generation error'));
    }
  }

  /** Speaks `text`; resolves once all audio has been delivered to `onAudio`. */
  async speak(text, onAudio) {
    await this.ready;
    this.onAudio = onAudio;
    const done = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error('Speech generation timed out')), RESPONSE_TIMEOUT_MS);
      this.pending = { resolve, reject, timer };
    });
    this.send({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<script>\n${text}\n</script>` }] },
    });
    this.send({ type: 'response.create' });
    await done;
  }

  /** Closes the session; anything still waiting on it fails with `error`. */
  close(error = new Error('The voice session was closed')) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.connectTimer);
    this.rejectReady(error);
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(error);
      this.pending = null;
    }
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

/** A realtime voice on OpenAI or a Gemini voice; locally the app's own voice, or a whole-recording voice on the local server. */
function createVoice(options) {
  const voice = options.local ? builtinVoice(options.model) : null;
  let session;
  if (voice) session = new BuiltinVoiceSession({ engine: options.engine, voice });
  else if (options.local) session = new LocalVoiceSession(options);
  else if (options.provider === 'gemini') session = new GeminiVoiceSession(options);
  else session = new VoiceSession(options);
  session.meta = { model: options.model, provider: options.provider, local: Boolean(options.local), free: Boolean(options.local || options.free) };
  return session;
}

/**
 * Speaks queued texts one after another and streams the audio to the UI.
 * emit(type, payload) receives: 'tts:start' {id, text}, 'tts:audio' {id, pcm},
 * 'tts:end' {id}, 'tts:error' {id, message}.
 */
class Speaker {
  /** @param {(call: { model: string, provider: string, local: boolean, free: boolean, usage: object | null }) => void} [onUsage]  what each spoken text used */
  constructor(getOptions, emit, onUsage = () => {}) {
    this.getOptions = getOptions;
    this.emit = emit;
    this.onUsage = onUsage;
    this.queue = [];
    this.warm = null;
    this.current = null;
    this.busy = false;
    this.nextId = 1;
    this.generation = 0;
  }

  /** Opens a voice session ahead of time so speech starts without connection delay. */
  prewarm() {
    if (this.warm && !this.warm.closed) return;
    try {
      const options = this.getOptions();
      // A realtime connection is worth opening early, and the built-in voice worth loading; a local server or Gemini has nothing to prepare.
      this.warm = options.local || options.provider === 'gemini' ? null : createVoice(options);
      if (options.local && builtinVoice(options.model)) options.engine.warm();
    } catch {
      this.warm = null;
    }
  }

  say(text) {
    const clean = String(text || '').trim();
    if (!clean) return;
    this.queue.push(clean);
    this.drain();
  }

  async drain() {
    if (this.busy) return;
    this.busy = true;
    const generation = this.generation;
    while (this.queue.length && generation === this.generation) {
      const text = this.queue.shift();
      const id = this.nextId++;
      let session = null;
      try {
        session = this.warm && !this.warm.closed ? this.warm : createVoice(this.getOptions());
        this.warm = null;
        this.current = session;
        this.emit('tts:start', { id, text });
        await session.speak(text, (pcm) => {
          if (generation === this.generation) this.emit('tts:audio', { id, pcm });
        });
        if (generation === this.generation) this.emit('tts:end', { id });
      } catch (error) {
        if (generation === this.generation) this.emit('tts:error', { id, message: error.message });
      } finally {
        if (session?.meta && (session.usage || session.meta.local)) this.onUsage({ ...session.meta, usage: session.usage || null });
        session?.close();
        if (this.current === session) this.current = null;
      }
    }
    if (generation === this.generation) this.busy = false;
  }

  /** Stops speaking immediately and drops everything queued. */
  stop() {
    this.generation++;
    this.queue = [];
    this.busy = false;
    this.current?.close();
    this.current = null;
    this.warm?.close();
    this.warm = null;
    this.emit('tts:stop', {});
  }
}

module.exports = { Speaker, VoiceSession };
