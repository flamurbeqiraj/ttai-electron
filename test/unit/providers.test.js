'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildOptions, openaiKind, geminiKind, geminiPaidOnly, installedId, builtinVoice, PROVIDERS, LOCAL_DEFAULTS } = require('../../src/main/providers');
const { outputBlocks, outputText } = require('../../src/main/gemini');
const { cleanReply, jsonBlock } = require('../../src/main/text');
const { pcmToWav, wavToPcm } = require('../../src/main/local-speech');
const { parseReply } = require('../../src/main/brain');

const day = (date) => Date.parse(date) / 1000;
const OPENAI = [
  { id: 'gpt-5', created: day('2025-08-01') },
  { id: 'gpt-6.2-sol', created: day('2026-09-01') },
  { id: 'gpt-6-luna', created: day('2026-05-01') },
  { id: 'gpt-6.2-mini', created: day('2026-09-02') },
  { id: 'gpt-6.2-sol-2026-09-01', created: day('2026-09-01') },
  { id: 'text-embedding-3-small', created: day('2024-01-01') },
  { id: 'text-embedding-3-large', created: day('2024-01-02') },
  { id: 'gpt-live-transcribe', created: day('2026-03-01') },
  { id: 'gpt-realtime-2.1-mini', created: day('2026-04-01') },
  { id: 'gpt-image-2.6-flare', created: day('2026-06-01') },
];

test('model names are sorted into the task they serve', () => {
  assert.equal(openaiKind('text-embedding-3-small'), 'embedding');
  assert.equal(openaiKind('gpt-image-2.6-flare'), 'image');
  assert.equal(openaiKind('gpt-live-transcribe'), 'stt');
  assert.equal(openaiKind('gpt-realtime-2.1-mini'), 'tts');
  assert.equal(openaiKind('gpt-6.2-sol'), 'chat');
  assert.equal(openaiKind('omni-moderation-latest'), 'other');
});

test('the full OpenAI list is ordered newest first', () => {
  const { all } = buildOptions('openai', 'main', OPENAI, 'gpt-6.2-sol');
  assert.equal(all.length, OPENAI.length);
  assert.deepEqual(all.slice(0, 3).map((o) => o.id), ['gpt-6.2-mini', 'gpt-6.2-sol-2026-09-01', 'gpt-6.2-sol']);
  assert.equal(all.at(-1).id, 'text-embedding-3-small');
  assert.equal(all[0].date, '2026-09');
});

test('models without a release date fall back to the version in their name', () => {
  const { all } = buildOptions('openai', 'main', [{ id: 'gpt-6-luna' }, { id: 'gpt-6.2-sol' }, { id: 'gpt-5' }], 'gpt-6.2-sol');
  assert.deepEqual(all.map((o) => o.id), ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-5']);
});

test('OpenAI suggestions fit the task: default first, then the newest of the right kind', () => {
  const main = buildOptions('openai', 'main', OPENAI, 'gpt-6.2-sol').suggested.map((o) => o.id);
  assert.equal(main[0], 'gpt-6.2-sol');
  assert.equal(main[1], 'gpt-5', 'full-size models come before small ones for answers');
  assert.ok(!main.includes('gpt-6.2-sol-2026-09-01'), 'dated snapshots are not suggested');
  assert.ok(!main.some((id) => /embedding|image|transcribe|realtime/.test(id)));

  const router = buildOptions('openai', 'router', OPENAI, 'gpt-6-luna').suggested.map((o) => o.id);
  assert.deepEqual(router.slice(0, 2), ['gpt-6-luna', 'gpt-6.2-mini']);

  assert.deepEqual(buildOptions('openai', 'embedding', OPENAI, 'text-embedding-3-small').suggested.map((o) => o.id), ['text-embedding-3-small', 'text-embedding-3-large']);
  assert.deepEqual(buildOptions('openai', 'tts', OPENAI, 'gpt-realtime-2.1-mini').suggested.map((o) => o.id), ['gpt-realtime-2.1-mini']);
});

test('a default the key cannot use is still listed, and says so', () => {
  const [first] = buildOptions('openai', 'image', OPENAI, 'gpt-image-9').suggested;
  assert.equal(first.id, 'gpt-image-9');
  assert.equal(first.installed, false);
  assert.match(first.note, /not available/);
});

test('local suggestions are offered even when nothing is downloaded', () => {
  for (const provider of ['ollama', 'lmstudio']) {
    for (const role of PROVIDERS[provider].roles) {
      const { suggested, all } = buildOptions(provider, role, [], LOCAL_DEFAULTS[provider].models[role]);
      assert.ok(suggested.length > 0, `${provider} ${role}`);
      // A server's model is fetched by hand; the app's own voice fetches itself.
      const server = suggested.filter((o) => !builtinVoice(o.id));
      assert.ok(server.every((o) => o.installed === false && /not downloaded/.test(o.note) && o.pull.includes(o.id)));
      assert.ok(suggested.every((o) => o.installed === false && (o.pull || /downloads when chosen/.test(o.note))));
      assert.deepEqual(all, []);
    }
  }
});

test('every local server speaks with the built-in voice by default', () => {
  for (const provider of ['ollama', 'lmstudio']) {
    assert.ok(PROVIDERS[provider].roles.includes('tts'), provider);
    assert.equal(builtinVoice(LOCAL_DEFAULTS[provider].models.tts), 'af_heart', provider);
  }
  assert.equal(builtinVoice('kokoro:bm_george'), 'bm_george');
  assert.equal(builtinVoice('kokoro'), 'af_heart');
  assert.equal(builtinVoice('phonon'), null);
  assert.equal(builtinVoice('kokoro-tts:latest'), null, "a server's model that merely has a similar name");

  const before = buildOptions('ollama', 'tts', [], 'kokoro:af_heart', false).suggested;
  assert.ok(before[0].installed === false && !before[0].pull && /downloads when chosen/.test(before[0].note));
  const after = buildOptions('ollama', 'tts', [], 'kokoro:af_heart', true).suggested;
  assert.deepEqual(after[0], { id: 'kokoro:af_heart', note: 'built in · American, female', installed: true, date: '' });
  assert.equal(after.find((o) => o.id === 'phonon').installed, false, "Ollama's own voice is still a model to pull");
});

test('downloaded local models are recognised under the name the server uses', () => {
  const installed = [{ id: 'nomic-embed-text:latest', created: 5 }, { id: 'qwen3:8b', created: 9 }, { id: 'my-own:1b', created: 1 }];
  const embedding = buildOptions('ollama', 'embedding', installed, 'nomic-embed-text');
  assert.deepEqual(embedding.suggested[0], { id: 'nomic-embed-text:latest', note: 'small, most used', installed: true, date: '' });
  const main = buildOptions('ollama', 'main', installed, 'qwen3.8:27b');
  assert.equal(main.suggested.find((o) => o.id === 'qwen3:8b').installed, true);
  assert.equal(main.suggested.find((o) => o.id === 'qwen3.8:27b').installed, false);
  assert.deepEqual(main.all.map((o) => o.id), ['qwen3:8b', 'nomic-embed-text:latest', 'my-own:1b']);

  assert.equal(installedId('ollama', 'qwen3:8b', ['qwen3:4b']), null, 'a different size is a different model');
  assert.equal(installedId('lmstudio', 'qwen/qwen3-8b', ['qwen3-8b@q4_k_m']), 'qwen3-8b@q4_k_m');
});

test('replies wrapped in reasoning or a code fence are still understood', () => {
  const json = '{"speech":"Hi there.","visual":{"type":"none","title":"","html":"","image_prompt":""},"memory":{"save":[],"forget":[]}}';
  assert.equal(cleanReply(`<think>hmm {not json}</think>\n${json}`), json);
  assert.equal(cleanReply('<think>still thinking'), '');
  assert.equal(cleanReply('```json\n' + json + '\n```'), json);
  assert.equal(jsonBlock(`Sure! ${json} Hope that helps.`), json);
  assert.equal(parseReply(`Here you go:\n${json}`).speech, 'Hi there.');
  assert.equal(parseReply('<think>x</think>Just plain words.').speech, 'Just plain words.');
});

test('WAV audio from a local voice is converted to 24 kHz mono PCM', () => {
  const pcm = Buffer.alloc(2400 * 2);
  for (let i = 0; i < 2400; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 12000), i * 2);
  assert.deepEqual(wavToPcm(pcmToWav(pcm)), pcm);

  // 48 kHz stereo is halved in rate and mixed down.
  const stereo = Buffer.alloc(4800 * 4);
  for (let i = 0; i < 4800; i++) {
    stereo.writeInt16LE(8000, i * 4);
    stereo.writeInt16LE(4000, i * 4 + 2);
  }
  const wav = pcmToWav(stereo, 48000);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48000 * 4, 28);
  wav.writeUInt16LE(4, 32);
  const out = wavToPcm(wav);
  assert.equal(out.length, 2400 * 2);
  assert.ok(Math.abs(out.readInt16LE(100) - 6000) <= 1);
  assert.throws(() => wavToPcm(Buffer.from('not audio at all')), /WAV/);
});

const GEMINI = ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash-tts', 'gemini-3.5-transcribe', 'gemini-3.5-transcribe-live', 'gemini-4-live', 'gemini-embedding-2', 'gemini-3.1-flash-lite-image', 'gemini-nano-banana-2.1', 'gemini-3.1-pro-preview'].map((id) => ({ id, created: 0 }));

test('Gemini model names are sorted into the task they serve', () => {
  assert.equal(geminiKind('gemini-3.8-flash'), 'chat');
  assert.equal(geminiKind('gemini-3.8-flash-tts'), 'tts');
  assert.equal(geminiKind('gemini-3.5-transcribe'), 'stt');
  assert.equal(geminiKind('gemini-3.5-transcribe-live'), 'other', 'the live models speak another protocol');
  assert.equal(geminiKind('gemini-embedding-2'), 'embedding');
  assert.equal(geminiKind('gemini-nano-banana-2.1'), 'image');
  assert.equal(geminiKind('veo-4'), 'other');
});

test('Gemini suggestions fit the task, and the free tier marks what it cannot use', () => {
  const free = buildOptions('gemini', 'main', GEMINI, 'gemini-3.8-flash', false, 'free');
  assert.equal(free.suggested[0].id, 'gemini-3.8-flash');
  assert.ok(free.suggested.every((o) => geminiKind(o.id) === 'chat' && !/preview/.test(o.id)));
  assert.match(free.suggested.find((o) => o.id === 'gemini-4-carbon').note, /paid tier only/);
  assert.equal(free.suggested.find((o) => o.id === 'gemini-4-hydrogen').note, '');
  assert.match(free.all.find((o) => o.id === 'gemini-nano-banana-2.1').note, /paid tier only/);
  assert.ok(geminiPaidOnly('gemini-3.1-pro-preview') && !geminiPaidOnly('gemini-3.8-flash-tts'));

  const paid = buildOptions('gemini', 'main', GEMINI, 'gemini-3.8-flash', false, 'paid');
  assert.ok(paid.suggested.every((o) => !/paid tier/.test(o.note)));
  assert.deepEqual(buildOptions('gemini', 'stt', GEMINI, 'gemini-3.5-transcribe').suggested.map((o) => o.id), ['gemini-3.5-transcribe']);

  // The app's own voice is offered next to Google's.
  const voices = buildOptions('gemini', 'tts', GEMINI, 'gemini-3.8-flash-tts', true).suggested.map((o) => o.id);
  assert.equal(voices[0], 'gemini-3.8-flash-tts');
  assert.ok(voices.includes('kokoro:af_heart'));
});

test("answers from Gemini's own API are read block by block", () => {
  const result = { steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: 'Hello ' }, { type: 'audio', data: 'AAAA' }, { type: 'text', text: 'there. ' }] }] };
  assert.equal(outputText(result), 'Hello there.');
  assert.equal(outputBlocks(result, 'audio').length, 1);
  assert.equal(outputText({}), '');
});
