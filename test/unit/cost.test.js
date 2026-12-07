'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Meter, readPricing, priceEntry, priceUsage, responsesUsage, realtimeUsage } = require('../../src/main/cost');

const pricing = readPricing(path.join(__dirname, '..', '..', 'assets', 'pricing.json'));
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test('text tokens are priced per million, cached input at its own rate', () => {
  const usage = responsesUsage({ input_tokens: 1500, input_tokens_details: { cached_tokens: 500 }, output_tokens: 300 });
  assert.deepEqual(usage, { input: 1000, cachedInput: 500, output: 300, searches: 0 });
  near(priceUsage(pricing, 'gpt-6.2-sol', usage), (1000 * 2 + 500 * 0.1 + 300 * 10) / 1e6);
});

test('web searches are charged per call', () => {
  near(priceUsage(pricing, 'gpt-6-luna', responsesUsage({ input_tokens: 0, output_tokens: 0 }, 2)), 0.02);
});

test('realtime speech separates text and audio tokens', () => {
  const usage = realtimeUsage({ input_token_details: { text_tokens: 60, audio_tokens: 0, cached_tokens: 0 }, output_token_details: { text_tokens: 0, audio_tokens: 400 } });
  near(priceUsage(pricing, 'gpt-realtime-2.1-mini', usage), (60 * 0.6 + 400 * 20) / 1e6);
});

test('transcription is priced by the minute', () => {
  near(priceUsage(pricing, 'gpt-live-transcribe', { seconds: 30 }), 0.017 / 2);
});

test('a dated snapshot uses its base model, an unknown model has no price', () => {
  assert.equal(priceEntry(pricing, 'gpt-6-luna-2026-09-01'), pricing.models['gpt-6-luna']);
  assert.equal(priceEntry(pricing, 'gpt-6-luna-pro'), null);
  assert.equal(priceUsage(pricing, 'some-new-model', { input: 10 }), null);
  assert.equal(priceUsage(pricing, 'gpt-live-transcribe', { input: 10 }), null, 'no token price for this model');
});

test('config.json can override or add prices', () => {
  const custom = readPricing(path.join(__dirname, '..', '..', 'assets', 'pricing.json'), { models: { 'my-model': { input: 1, output: 2 } } });
  near(priceUsage(custom, 'my-model', { input: 1e6, output: 1e6 }), 3);
  assert.ok(custom.models['gpt-6-luna']);
});

test('a meter adds up a request and says what it could not price', () => {
  const meter = new Meter(pricing);
  meter.add({ role: 'stt', model: 'gpt-live-transcribe', usage: { seconds: 6 } });
  meter.add({ role: 'router', model: 'gpt-6-luna', usage: { input: 200, output: 20 } });
  meter.add({ role: 'main', model: 'gpt-6.2-sol', usage: { input: 1000, output: 100 } });
  meter.add({ role: 'main', model: 'gpt-6.2-sol', usage: { input: 1000, output: 100 } });
  let summary = meter.summary();
  near(summary.usd, 0.0017 + (200 * 0.1 + 20 * 0.5) / 1e6 + (2000 * 2 + 200 * 10) / 1e6);
  assert.deepEqual([summary.tokensIn, summary.tokensOut, summary.unpriced, summary.free, summary.parts.length], [2200, 220, [], false, 3]);

  meter.add({ role: 'image', model: 'gpt-image-2.6-flare', usage: { images: 1 } });
  summary = meter.summary();
  assert.deepEqual(summary.unpriced, ['image']);
  assert.equal(summary.parts.at(-1).usd, null);
});

test('local models cost nothing', () => {
  const meter = new Meter(pricing);
  meter.add({ role: 'main', model: 'qwen3:8b', local: true, usage: {} });
  assert.deepEqual([meter.summary().usd, meter.summary().free, meter.summary().unpriced], [0, true, []]);
});

test("Gemini's free tier costs nothing, its paid tier is priced", () => {
  const { interactionUsage } = require('../../src/main/cost');
  const free = new Meter(pricing);
  free.add({ role: 'main', model: 'gemini-3.8-flash', free: true, usage: { input: 1000, output: 500 } });
  const summary = free.summary();
  assert.deepEqual([summary.usd, summary.free, summary.local, summary.tokensIn], [0, true, false, 1000]);

  near(priceUsage(pricing, 'gemini-3.8-flash', { input: 1_000_000, output: 1_000_000 }), 4.5);
  near(priceUsage(pricing, 'gemini-3.1-flash-lite-image', { images: 1 }), 0.0336);
  near(priceUsage(pricing, 'gemini-3.5-flash-lite', { input: 0, searches: 2 }), 0);

  // Speech: text in, audio out, each at its own rate.
  const speech = interactionUsage({
    total_input_tokens: 40,
    total_output_tokens: 300,
    total_thought_tokens: 0,
    input_tokens_by_modality: [{ modality: 'text', tokens: 40 }],
    output_tokens_by_modality: [{ modality: 'audio', tokens: 300 }],
  });
  assert.deepEqual([speech.input, speech.output, speech.audioOutput, speech.searches], [40, 0, 300, 0]);
  near(priceUsage(pricing, 'gemini-3.8-flash-tts', speech), (40 * 0.5 + 300 * 9) / 1e6);
  assert.equal(interactionUsage({ grounding_tool_count: [{ type: 'google_search', count: 3 }] }).searches, 3);
});
