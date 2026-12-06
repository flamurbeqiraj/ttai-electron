'use strict';
// The built-in voice, in its own process (see builtin-voice.js): loads the
// Kokoro model from the folder given as the first argument and turns text into
// 24 kHz mono PCM16, one sentence at a time so speech can start early.
//
// in:  { type: 'load' } | { type: 'speak', id, text, voice } | { type: 'cancel', id }
// out: { type: 'audio', id, pcm } | { type: 'done', id } | { type: 'error', id, message }

const path = require('node:path');

const MODEL_ROOT = process.argv[2];
const MODEL_ID = process.argv[3];
const port = process.parentPort;

let loading = null;
let Splitter = null;
const cancelled = new Set();
// Sentences are generated one after another, also across requests.
let queue = Promise.resolve();

function load() {
  loading ??= (async () => {
    const { KokoroTTS, TextSplitterStream } = require('kokoro-js');
    Splitter = TextSplitterStream;
    // The settings of the copy of transformers.js that kokoro-js itself uses.
    const { env } = require(require.resolve('@huggingface/transformers', { paths: [path.dirname(require.resolve('kokoro-js'))] }));
    // Only the files this app downloaded and checked are ever loaded.
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = MODEL_ROOT;
    return KokoroTTS.from_pretrained(MODEL_ID, { dtype: 'q8', device: 'cpu' });
  })();
  return loading;
}

function toPcm16(samples) {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2);
  return pcm;
}

async function speak({ id, text, voice }) {
  const tts = await load();
  if (!Object.hasOwn(tts.voices, voice)) throw new Error(`the built-in voice has no voice called "${voice}"`);
  // Given the text itself, the library waits for more of it forever; a closed splitter ends after the last sentence.
  const sentences = new Splitter();
  sentences.push(text);
  sentences.close();
  for await (const part of tts.stream(sentences, { voice })) {
    if (cancelled.has(id)) return;
    port.postMessage({ type: 'audio', id, pcm: toPcm16(part.audio.audio) });
  }
}

port.on('message', ({ data }) => {
  if (data.type === 'load') {
    load().catch(() => {});
  } else if (data.type === 'cancel') {
    cancelled.add(data.id);
  } else if (data.type === 'speak') {
    queue = queue.then(async () => {
      try {
        if (!cancelled.has(data.id)) await speak(data);
        port.postMessage({ type: 'done', id: data.id });
      } catch (error) {
        port.postMessage({ type: 'error', id: data.id, message: error.message });
      } finally {
        cancelled.delete(data.id);
      }
    });
  }
});
