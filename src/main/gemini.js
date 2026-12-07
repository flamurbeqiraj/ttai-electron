'use strict';
// Google Gemini. Thinking, routing and embeddings go through Gemini's
// OpenAI-compatible API (see brain.js); everything here uses its native
// Interactions API: listening, the voice, pictures, web lookups and the model list.

const { LocalSttSession, pcmToWav, wavToPcm } = require('./local-speech');

const API_REVISION = '2026-05-20';
const LIST_TIMEOUT_MS = 15_000;
const TRANSCRIBE_TIMEOUT_MS = 60_000;
const SPEAK_TIMEOUT_MS = 90_000;
const IMAGE_TIMEOUT_MS = 180_000;
const LOOKUP_TIMEOUT_MS = 60_000;
const AUDIO_CHUNK_BYTES = 9600;
const RATE = 24000;
const MAX_SOURCES = 8;
const OVERLOAD_RETRY_MS = 1500;

function headers(apiKey) {
  return { 'content-type': 'application/json', 'x-goog-api-key': apiKey, 'Api-Revision': API_REVISION };
}

/** An Error that carries the HTTP status, like the OpenAI client's errors do. */
async function failure(response) {
  let message = '';
  try {
    const body = await response.text();
    const parsed = JSON.parse(body);
    message = parsed?.error?.message || (Array.isArray(parsed) ? parsed[0]?.error?.message : '') || body.slice(0, 300);
  } catch {
    /* no readable body */
  }
  const error = new Error(message || `Gemini answered HTTP ${response.status}`);
  error.status = response.status;
  return error;
}

function timed(signal, timeoutMs) {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
}

/**
 * One request to the Interactions API. Nothing is kept on Google's side.
 * @param {{ nativeURL: string, apiKey: string }} target
 * @param {object} body
 * @param {{ signal?: AbortSignal, timeoutMs: number, simpler?: object }} options
 *   `simpler`: sent instead when the first body is refused as invalid (an option this model does not take).
 */
async function interact(target, body, { signal, timeoutMs, simpler }) {
  const send = (payload) =>
    fetch(`${target.nativeURL}/interactions`, {
      method: 'POST',
      headers: headers(target.apiKey),
      body: JSON.stringify({ store: false, ...payload }),
      signal: timed(signal, timeoutMs),
    });
  let response = await send(body);
  // "High demand": usually over a moment later.
  if (response.status === 503 && !signal?.aborted) {
    await new Promise((resolve) => setTimeout(resolve, OVERLOAD_RETRY_MS));
    response = await send(body);
  }
  if (response.status === 400 && simpler) {
    const first = await failure(response);
    // A refused key is not a reason to try again.
    if (/api key/i.test(first.message)) throw first;
    console.warn(`[gemini] retrying with a simpler request: ${first.message}`);
    response = await send(simpler);
  }
  if (!response.ok) throw await failure(response);
  const result = await response.json();
  if (result.status === 'failed' || result.status === 'cancelled') {
    throw new Error(result.errors?.[0]?.message || result.error?.message || `Gemini reported the request as ${result.status}`);
  }
  return result;
}

/** The content blocks of one type ('text', 'audio', 'image') in what the model answered. */
function outputBlocks(result, type) {
  const blocks = [];
  for (const step of result?.steps || []) {
    if (step?.type !== 'model_output') continue;
    for (const block of step.content || []) if (block?.type === type) blocks.push(block);
  }
  return blocks;
}

function outputText(result) {
  return outputBlocks(result, 'text')
    .map((block) => block.text || '')
    .join('')
    .trim();
}

/** The models a key can use: [{ id, created: 0 }]. */
async function listGeminiModels(nativeURL, apiKey) {
  const models = new Map();
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const response = await fetch(`${nativeURL}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, {
      headers: headers(apiKey),
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    if (!response.ok) throw await failure(response);
    const body = await response.json();
    for (const model of body.models || []) {
      const id = String(model.name || '').replace(/^models\//, '') || String(model.baseModelId || '');
      if (id) models.set(id, { id, created: 0 });
    }
    pageToken = body.nextPageToken || '';
    if (!pageToken) break;
  }
  return [...models.values()];
}

/** True when Google says the key itself is the problem (it answers 400 for a malformed key). */
function keyRejected(error) {
  return error?.status === 401 || error?.status === 403 || /api key not valid|api_key_invalid|invalid api key/i.test(String(error?.message));
}

/**
 * One listening turn: the whole recording is transcribed when the user stops
 * talking. Same events and methods as the other listening sessions.
 */
class GeminiSttSession extends LocalSttSession {
  constructor({ nativeURL, apiKey, ...options }) {
    super({ ...options, baseURL: nativeURL });
    this.target = { nativeURL, apiKey };
    this.unreachable = 'Gemini could not be reached. Check your internet connection.';
  }

  async transcribe(pcm) {
    const { model, languages, wakePhrase } = this.options;
    const audio = { type: 'audio', data: pcmToWav(pcm).toString('base64'), mime_type: 'audio/wav' };
    const options = { signal: this.abort.signal, timeoutMs: TRANSCRIBE_TIMEOUT_MS };
    let result;
    if (/transcribe/i.test(model)) {
      // The assistant's name is rarely a dictionary word; telling the model about it keeps the wake phrase recognisable.
      const name = String(wakePhrase || '').trim().split(/\s+/).pop();
      const transcription = { custom_vocabulary: [name].filter(Boolean) };
      if (Array.isArray(languages) && languages.length) transcription.language_codes = languages;
      result = await interact(this.target, { model, input: [audio], generation_config: { transcription_config: transcription } }, { ...options, simpler: { model, input: [audio] } });
    } else {
      // Any Gemini model that takes audio can be asked for the words.
      const prompt = `Write down exactly what is said in this recording, in the language spoken. Reply with the words only; reply with nothing when there is no speech. It may start with "${wakePhrase}".`;
      result = await interact(this.target, { model, input: [{ type: 'text', text: prompt }, audio] }, options);
    }
    return outputText(result);
  }
}

const VOICE_STYLE = 'warm, relaxed and natural, like a real person talking to a friend';

/** Text to speech with a Gemini voice: same shape as the realtime VoiceSession. */
class GeminiVoiceSession {
  constructor({ nativeURL, apiKey, model, voice }) {
    this.target = { nativeURL, apiKey };
    this.model = model;
    this.voice = voice || 'Kore';
    this.closed = false;
    this.usage = null;
    this.abort = new AbortController();
  }

  /** Speaks `text`; resolves once all audio has been delivered to `onAudio`. */
  async speak(text, onAudio) {
    const body = { model: this.model, response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice: this.voice }] } };
    const styled = [{ type: 'user_input', content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style: VOICE_STYLE }] }] }];
    let result;
    try {
      result = await interact(this.target, { ...body, input: styled }, { signal: this.abort.signal, timeoutMs: SPEAK_TIMEOUT_MS, simpler: { ...body, input: text } });
    } catch (error) {
      if (this.closed) throw new Error('The voice session was closed');
      throw /fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT/i.test(String(error.cause?.message || error.message)) ? new Error('Gemini could not be reached') : error;
    }
    this.usage = result.usage || null;
    const [audio] = outputBlocks(result, 'audio');
    if (!audio?.data) throw new Error('Gemini returned no audio');
    const bytes = Buffer.from(audio.data, 'base64');
    // A complete answer is a WAV file; raw audio is 24 kHz mono PCM16 already.
    const pcm = bytes.toString('latin1', 0, 4) === 'RIFF' ? wavToPcm(bytes, RATE) : bytes;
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

/** A picture for `prompt`. @returns {Promise<{ base64: string, mimeType: string }>} */
async function generateImage(target, prompt, signal) {
  const body = { model: target.model, input: prompt };
  const result = await interact(target, { ...body, response_format: { type: 'image', aspect_ratio: '3:2' } }, { signal, timeoutMs: IMAGE_TIMEOUT_MS, simpler: { ...body, response_format: { type: 'image' } } });
  const [image] = outputBlocks(result, 'image');
  if (!image?.data) throw new Error(outputText(result) || 'Gemini returned no image');
  return { base64: image.data, mimeType: image.mime_type || 'image/jpeg' };
}

/**
 * Looks something up with Google Search and reports what it found.
 * @returns {Promise<{ text: string, sources: { title: string, url: string }[], usage: object | null }>}
 */
async function webLookup(target, question, signal) {
  const result = await interact(
    target,
    {
      model: target.model,
      system_instruction:
        'You look things up on the web for a voice assistant. Search for what the request needs and report the facts found: concrete, current, with numbers, names and dates. No small talk, no advice on what to do next. Say plainly when the search did not answer the request.',
      input: question,
      tools: [{ type: 'google_search' }],
    },
    { signal, timeoutMs: LOOKUP_TIMEOUT_MS },
  );
  const sources = new Map();
  for (const block of outputBlocks(result, 'text')) {
    for (const note of block.annotations || []) {
      if (note?.type === 'url_citation' && note.url && sources.size < MAX_SOURCES) sources.set(note.url, { title: String(note.title || ''), url: String(note.url) });
    }
  }
  return { text: outputText(result), sources: [...sources.values()], usage: result.usage || null };
}

module.exports = { GeminiSttSession, GeminiVoiceSession, listGeminiModels, generateImage, webLookup, keyRejected, outputBlocks, outputText };
